#!/usr/bin/env python3
"""Fan and light control for MyAI. Runs as root, and does nothing else.

The website talks to it over a private socket: one line of JSON in, one out.
Fans always go back to the motherboard's own control when a part gets hot, when a
temperature can't be read, and when this program stops for any reason.
"""
import ctypes
import glob
import json
import os
import pwd
import re
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time

SYS = os.environ.get("MYAI_HW_SYS", "/sys/class/hwmon")
BOOST = os.environ.get("MYAI_HW_BOOST", "/sys/devices/system/cpu/cpufreq/boost")
RUN = os.environ.get("MYAI_HW_RUN", "/run/myai-hw")
STATE = os.environ.get("MYAI_HW_STATE", "/var/lib/myai-hw")
OPENRGB = shlex.split(os.environ.get("MYAI_HW_OPENRGB", "openrgb"))

MODES = ("force-on", "on", "auto", "off", "force-off")
SPEED = {"force-on": 100, "on": 60}
GENTLE = 45  # Slow, but enough for most fans to start turning.
# Degrees C: start helping gently / hand back to the motherboard / cool again.
LIMITS = {"cpu": (70, 85, 55), "gpu": (75, 84, 60), "disk": (65, 75, 55)}
CPU_CHIPS = ("k10temp", "zenpower", "coretemp")


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def number(path):
    try:
        return int(read(path))
    except (TypeError, ValueError):
        return None


def write(path, value):
    with open(path, "w") as f:
        f.write(str(value))


def save(path, data):
    with open(path + ".tmp", "w") as f:
        json.dump(data, f)
    os.replace(path + ".tmp", path)


def record(path, line, keep=3000):
    """Adds a line and makes sure it is really on the disk, in case the power goes."""
    try:
        if os.path.exists(path) and os.path.getsize(path) > keep * 120:
            with open(path) as f:
                tail = f.readlines()[-keep // 2:]
            with open(path + ".tmp", "w") as f:
                f.writelines(tail)
            os.replace(path + ".tmp", path)
        with open(path, "a") as f:
            f.write(line + "\n")
            f.flush()
            os.fsync(f.fileno())
    except OSError as err:
        print(f"Could not write {path}: {err}", flush=True)


def load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


class Nvidia:
    """NVIDIA cards, through the driver's own library. Absent is fine."""

    def __init__(self):
        self.cards = []
        self.manual = False
        try:
            self.lib = ctypes.CDLL("libnvidia-ml.so.1")
            if self.lib.nvmlInit_v2() != 0:
                return
            count = ctypes.c_uint()
            self.lib.nvmlDeviceGetCount_v2(ctypes.byref(count))
            for i in range(count.value):
                card, fans = ctypes.c_void_p(), ctypes.c_uint()
                if self.lib.nvmlDeviceGetHandleByIndex_v2(i, ctypes.byref(card)) == 0:
                    self.lib.nvmlDeviceGetNumFans(card, ctypes.byref(fans))
                    self.cards.append((card, fans.value))
        except (OSError, AttributeError):
            self.cards = []

    def temperature(self):
        temps = []
        for card, _ in self.cards:
            value = ctypes.c_uint()
            if self.lib.nvmlDeviceGetTemperature(card, 0, ctypes.byref(value)) == 0:
                temps.append(value.value)
        return max(temps, default=None)

    def speed(self):
        value = ctypes.c_uint()
        for card, fans in self.cards:
            if fans and self.lib.nvmlDeviceGetFanSpeed(card, ctypes.byref(value)) == 0:
                return value.value
        return None

    def set(self, percent):
        """None gives control back to the card, which stops its fans when cool."""
        if percent is None and not self.manual:
            return
        for card, fans in self.cards:
            for fan in range(fans):
                try:
                    if percent is None:
                        self.lib.nvmlDeviceSetDefaultFanSpeed_v2(card, fan)
                    else:
                        self.lib.nvmlDeviceSetFanSpeed_v2(card, fan, percent)
                except AttributeError:
                    return
        self.manual = percent is not None


class Fans:
    """The motherboard's fan sockets."""

    def __init__(self):
        # Kept on disk, so fans can be handed back even after a crash.
        self.memory = os.path.join(RUN, "original.json")
        self.original = load(self.memory)

    def find(self):
        found = {}
        for pwm in sorted(glob.glob(f"{SYS}/hwmon*/pwm[0-9]*")):
            if not re.fullmatch(r"pwm\d+", os.path.basename(pwm)):
                continue
            chip = read(os.path.join(os.path.dirname(pwm), "name")) or "fan"
            n = os.path.basename(pwm)[3:]
            # Graphics cards look after themselves, and need no help from here.
            if number(pwm + "_enable") is None or chip in ("amdgpu", "nouveau"):
                continue
            base = os.path.join(os.path.dirname(pwm), "fan" + n)
            label = read(base + "_label") or f"Fan {n}"
            found[f"{chip}-{n}"] = {"pwm": pwm, "label": label, "rpm": number(base + "_input")}
        return found

    def set(self, key, pwm, percent):
        if percent is None:
            return self.release(key, pwm)
        if key not in self.original:
            self.original[key] = [number(pwm + "_enable"), number(pwm)]
            save(self.memory, self.original)
        value = round(percent * 255 / 100)
        if number(pwm + "_enable") != 1:
            write(pwm + "_enable", 1)
        if number(pwm) != value:
            write(pwm, value)

    def release(self, key, pwm):
        if key not in self.original:
            return
        enable, value = self.original[key]
        if enable == 1 and value is not None:
            write(pwm, value)
        write(pwm + "_enable", enable)
        del self.original[key]
        save(self.memory, self.original)

    def release_all(self):
        for key, fan in self.find().items():
            try:
                self.release(key, fan["pwm"])
            except OSError:
                # Last resort: full speed is always safe.
                try:
                    write(fan["pwm"] + "_enable", 1)
                    write(fan["pwm"], 255)
                except OSError as err:
                    print(f"Could not release {key}: {err}", flush=True)


class Lights:
    def __init__(self, state):
        self.state = state
        self.devices = None
        self.error = None
        self.lock = threading.Lock()

    def run(self, *args):
        env = {**os.environ, "HOME": STATE, "QT_QPA_PLATFORM": "offscreen"}
        return subprocess.run([*OPENRGB, "--noautoconnect", *args], env=env, capture_output=True, text=True, timeout=90)

    def scan(self):
        devices = []
        for line in self.run("--list-devices").stdout.splitlines():
            if m := re.match(r"(\d+): (.+)", line):
                devices.append({"id": m[1], "name": m[2].strip(), "modes": [], "current": None})
            elif devices and (m := re.match(r"\s+Modes: (.+)", line)):
                # Like: [Direct] Static 'Rainbow Wave'   (brackets: the current one)
                for quoted, plain in re.findall(r"\[?'([^']+)'\]?|(\[?[^\s'\[\]]+\]?)", m[1]):
                    name = quoted or plain.strip("[]")
                    devices[-1]["modes"].append(name)
                current = re.search(r"\['?([^'\]]+)'?\]", m[1])
                devices[-1]["current"] = current[1] if current else None
        return devices

    def apply(self, on):
        """Slow, so it runs on its own thread."""
        with self.lock:
            try:
                devices = self.scan()
                remembered = self.state.setdefault("light_modes", {})
                failed = []
                for d in devices:
                    lower = {m.lower(): m for m in d["modes"]}
                    if on:
                        mode = remembered.get(d["name"]) or lower.get("static") or lower.get("direct")
                        args = ["--mode", mode, "--color", "FFFFFF"] if mode and mode.lower() in ("static", "direct") else ["--mode", mode] if mode else None
                    else:
                        if d["current"] and d["current"].lower() != "off" and d["name"] not in remembered:
                            remembered[d["name"]] = d["current"]
                        if "off" in lower:
                            args = ["--mode", lower["off"]]
                        else:
                            dark = lower.get("static") or lower.get("direct")
                            args = ["--mode", dark, "--color", "000000"] if dark else None
                    if args is None or self.run("--device", d["id"], *args).returncode != 0:
                        failed.append(d["name"])
                if on:
                    remembered.clear()
                self.devices = [d["name"] for d in devices]
                self.error = f"These didn't respond: {', '.join(failed)}" if failed else None
            except FileNotFoundError:
                self.error = "OpenRGB isn't installed."
            except subprocess.TimeoutExpired:
                self.error = "The lights took too long to respond."


class Control:
    def __init__(self):
        os.makedirs(STATE, mode=0o700, exist_ok=True)
        self.file = os.path.join(STATE, "state.json")
        self.state = {"lights": True, "night": {"on": False, "from": "23:00", "to": "08:00"}, "skip": [], **load(self.file)}
        self.mode = "auto"  # Never start up with the fans off.
        self.override = False
        self.was_night = False
        self.guard = None
        self.note = None
        self.temps = {}
        self.fans, self.gpu, self.lights = Fans(), Nvidia(), Lights(self.state)
        self.lights_now = True
        self.boost = None
        self.recorded = (0, None)
        self.lock = threading.RLock()

    def is_night(self, now=None):
        night = self.state["night"]
        if not night["on"] or night["from"] == night["to"]:
            return False
        clock = time.strftime("%H:%M", now or time.localtime())
        start, end = night["from"], night["to"]
        return start <= clock < end if start < end else clock >= start or clock < end

    def read_temps(self):
        temps = {}
        for chip in glob.glob(f"{SYS}/hwmon*"):
            name = read(f"{chip}/name")
            kind = "cpu" if name in CPU_CHIPS else "disk" if name in ("nvme", "drivetemp") else None
            if kind:
                values = [v / 1000 for v in map(number, glob.glob(f"{chip}/temp*_input")) if v is not None]
                if values:
                    temps[kind] = max([temps.get(kind, 0), *values])
        gpu = self.gpu.temperature()
        if gpu is not None:
            temps["gpu"] = gpu
        self.temps = temps
        return temps

    def update_guard(self, temps):
        if "cpu" not in temps:
            self.guard, self.note = "hot", "The processor temperature can't be read, so the fans stay automatic."
            return
        hot = [k for k, t in temps.items() if t >= LIMITS[k][1]]
        warm = [k for k, t in temps.items() if t >= LIMITS[k][0]]
        cool = all(t <= LIMITS[k][2] for k, t in temps.items())
        names = {"cpu": "processor", "gpu": "graphics card", "disk": "disk"}
        if hot:
            self.guard = "hot"
            self.note = f"The {names[hot[0]]} reached {temps[hot[0]]:.0f} °C, so the fans are automatic until it cools."
        elif cool:
            self.guard = self.note = None
        elif warm and self.guard is None:
            self.guard = "warm"
            self.note = f"The {names[warm[0]]} is at {temps[warm[0]]:.0f} °C."

    def speed(self, mode):
        """Percent for the motherboard's fans. None means the motherboard decides."""
        if self.guard == "hot" or mode == "auto":
            return None
        if mode == "off":
            return GENTLE if self.guard == "warm" else 0
        return 0 if mode == "force-off" else SPEED[mode]

    def current(self):
        return "off" if self.was_night and not self.override else self.mode

    def step(self):
        with self.lock:
            night = self.is_night()
            if night != self.was_night:
                self.was_night, self.override = night, False
            self.update_guard(self.read_temps())
            mode = self.current()
            percent = self.speed(mode)
            for key, fan in self.fans.find().items():
                try:
                    self.fans.set(key, fan["pwm"], None if self.skipped(key, fan) else percent)
                except OSError as err:
                    print(f"{key}: {err}", flush=True)
            # A card's own control already stops its fans when cool, and can't be
            # beaten by hand: drivers refuse very low speeds.
            self.gpu.set(percent if mode in SPEED else None)
            self.set_boost(mode not in ("off", "force-off"))
            self.keep_record(mode)
            lights = self.state["lights"] and not (night and not self.override)
            if lights != self.lights_now:
                self.lights_now = lights
                threading.Thread(target=self.lights_job, args=(lights,), daemon=True).start()

    def keep_record(self, mode):
        """Every minute, and at once when the mode or a warning changes."""
        then, what = self.recorded
        if time.monotonic() - then < 60 and what == (mode, self.guard):
            return
        self.recorded = (time.monotonic(), (mode, self.guard))
        temps = " ".join(f"{k}={t:.0f}C" for k, t in self.temps.items())
        speeds = ",".join(str(f["rpm"]) for f in self.fans.find().values() if f["rpm"] is not None)
        record(os.path.join(STATE, "history"), f"{time.strftime('%Y-%m-%d %H:%M:%S')} fans={mode} {temps} rpm={speeds or '-'}{' ' + self.guard if self.guard else ''}")

    def lights_job(self, on):
        self.lights.apply(on)
        self.save()

    def skipped(self, key, fan):
        # Stopping a water pump is dangerous, whatever else is chosen.
        return key in self.state["skip"] or "pump" in fan["label"].lower()

    def set_boost(self, on):
        """Without its short speed bursts the processor stays much cooler."""
        now = number(BOOST)
        if now is None:
            return
        try:
            if not on:
                if now == 1:
                    self.boost = 1
                    write(BOOST, 0)
            elif self.boost == 1:
                write(BOOST, 1)
                self.boost = None
        except OSError:
            pass

    def save(self):
        with self.lock:
            save(self.file, self.state)

    def change(self, request):
        with self.lock:
            if "fan" in request:
                if request["fan"] not in MODES:
                    raise ValueError("Unknown fan mode.")
                self.mode, self.override = request["fan"], self.is_night()
            if "lights" in request:
                self.state["lights"] = request["lights"] is True
                if self.state["lights"]:
                    self.override = self.is_night()
            if "night" in request:
                night = request["night"]
                times = [night.get("from"), night.get("to")]
                if not all(isinstance(t, str) and re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", t) for t in times):
                    raise ValueError("Times must look like 23:00.")
                self.state["night"] = {"on": night.get("on") is True, "from": times[0], "to": times[1]}
                self.override = False
            if "skip" in request:
                if not isinstance(request["skip"], list) or not all(isinstance(k, str) for k in request["skip"]):
                    raise ValueError("Unknown fan.")
                self.state["skip"] = request["skip"][:64]
            self.save()
            self.step()

    def status(self):
        with self.lock:
            fans = [{"id": k, "label": f["label"], "rpm": f["rpm"], "skip": self.skipped(k, f), "pump": "pump" in f["label"].lower()}
                    for k, f in self.fans.find().items()]
            return {
                "fan": self.current(), "night_now": self.was_night and not self.override, "night": self.state["night"],
                "lights": self.lights_now, "lights_busy": self.lights.lock.locked(), "light_devices": self.lights.devices, "light_error": self.lights.error,
                "fans": fans, "gpu_fan": self.gpu.speed(), "temps": self.temps,
                "note": self.note if self.current() != "auto" else None,
            }

    def stop(self):
        with self.lock:
            self.gpu.set(None)
            self.fans.release_all()
            self.set_boost(True)


def serve(control, user):
    path = os.path.join(RUN, "sock")
    if os.path.exists(path):
        os.unlink(path)
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    os.chmod(path, 0o600)
    if user:
        os.chown(path, pwd.getpwnam(user).pw_uid, -1)
    server.listen(8)

    def answer(client):
        with client:
            client.settimeout(5)
            try:
                line = client.makefile("rb").readline(65536)
                request = json.loads(line)
                if request:
                    control.change(request)
                reply = control.status()
            except (ValueError, AttributeError, TypeError) as err:
                reply = {"error": str(err)}
            except OSError:
                return
            try:
                client.sendall(json.dumps(reply).encode() + b"\n")
            except OSError:
                pass

    while True:
        client, _ = server.accept()
        threading.Thread(target=answer, args=(client,), daemon=True).start()


def notify(message):
    """Tells systemd we're alive. If we hang, it restarts us and frees the fans."""
    address = os.environ.get("NOTIFY_SOCKET")
    if address:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            s.sendto(message.encode(), "\0" + address[1:] if address[0] == "@" else address)


def main():
    os.makedirs(RUN, mode=0o755, exist_ok=True)
    if "--release" in sys.argv:
        Fans().release_all()
        gpu = Nvidia()
        gpu.manual = True
        gpu.set(None)
        try:
            if number(BOOST) == 0:
                write(BOOST, 1)
        except OSError as err:
            print(f"The processor's speed setting could not be changed back: {err}", flush=True)
        return
    user = sys.argv[sys.argv.index("--user") + 1] if "--user" in sys.argv else None
    control = Control()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    threading.Thread(target=serve, args=(control, user), daemon=True).start()
    try:
        notify("READY=1")
        while True:
            control.step()
            notify("WATCHDOG=1")
            time.sleep(2)
    finally:
        control.stop()


if __name__ == "__main__":
    main()
