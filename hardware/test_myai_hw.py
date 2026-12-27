import json
import os
import stat
import tempfile
import time
import unittest

ROOT = tempfile.mkdtemp()
for name in ("SYS", "RUN", "STATE"):
    os.environ[f"MYAI_HW_{name}"] = os.path.join(ROOT, name)
    os.makedirs(os.path.join(ROOT, name))
os.environ["MYAI_HW_BOOST"] = os.path.join(ROOT, "boost")
RGB = os.path.join(ROOT, "openrgb")
os.environ["MYAI_HW_OPENRGB"] = f"'{RGB}'"
import myai_hw as hw  # noqa: E402


def put(path, value):
    path = os.path.join(ROOT, path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(str(value))


def get(path):
    return hw.read(os.path.join(ROOT, path))


class HardwareTest(unittest.TestCase):
    def setUp(self):
        put("SYS/hwmon0/name", "k10temp")
        self.heat(40)
        put("SYS/hwmon1/name", "nct6798")
        for n, label in ((1, None), (2, "CPU fan"), (3, "AIO Pump")):
            put(f"SYS/hwmon1/pwm{n}", 120)
            put(f"SYS/hwmon1/pwm{n}_enable", 5)
            put(f"SYS/hwmon1/fan{n}_input", 900)
            if label:
                put(f"SYS/hwmon1/fan{n}_label", label)
        put("boost", 1)
        for f in ("RUN/original.json", "STATE/state.json", "rgb.log"):
            if os.path.exists(os.path.join(ROOT, f)):
                os.unlink(os.path.join(ROOT, f))
        with open(RGB, "w") as f:
            f.write(f"""#!/bin/sh
echo "$@" >> "{ROOT}/rgb.log"
case "$*" in *--list-devices*) printf "0: Board\\n  Type: Motherboard\\n  Modes: Direct 'Rainbow Wave' [Static] Off\\n1: RAM\\n  Modes: ['Color Cycle'] Direct\\n";; esac
""")
        os.chmod(RGB, stat.S_IRWXU)
        self.c = hw.Control()

    def heat(self, degrees):
        put("SYS/hwmon0/temp1_input", int(degrees * 1000))

    def pwm(self, n=1):
        return get(f"SYS/hwmon1/pwm{n}_enable"), get(f"SYS/hwmon1/pwm{n}")

    def test_modes(self):
        for mode, value in (("force-on", "255"), ("on", "153"), ("off", "0"), ("force-off", "0")):
            self.c.change({"fan": mode})
            self.assertEqual(self.pwm(), ("1", value), mode)
        self.c.change({"fan": "auto"})
        self.assertEqual(self.pwm()[0], "5")
        with self.assertRaises(ValueError):
            self.c.change({"fan": "melt"})

    def test_a_pump_is_never_touched(self):
        self.c.change({"fan": "force-off"})
        self.assertEqual(self.pwm(3), ("5", "120"))

    def test_skipped_fan_is_given_back(self):
        self.c.change({"fan": "off"})
        self.c.change({"skip": ["nct6798-1"]})
        self.assertEqual(self.pwm(1)[0], "5")
        self.assertEqual(self.pwm(2), ("1", "0"))

    def test_off_helps_gently_when_warm(self):
        self.c.change({"fan": "off"})
        self.heat(72); self.c.step()
        self.assertEqual(self.pwm(), ("1", "115"))
        self.heat(60); self.c.step()
        self.assertEqual(self.pwm(), ("1", "115"), "keeps going until properly cool")
        self.heat(54); self.c.step()
        self.assertEqual(self.pwm(), ("1", "0"))

    def test_force_off_still_yields_when_hot(self):
        self.c.change({"fan": "force-off"})
        self.heat(80); self.c.step()
        self.assertEqual(self.pwm(), ("1", "0"))
        self.heat(86); self.c.step()
        self.assertEqual(self.pwm()[0], "5")
        self.assertIn("86", self.c.status()["note"])
        self.heat(70); self.c.step()
        self.assertEqual(self.pwm()[0], "5")
        self.heat(50); self.c.step()
        self.assertEqual(self.pwm(), ("1", "0"))

    def test_no_temperature_means_automatic(self):
        self.c.change({"fan": "force-off"})
        os.unlink(os.path.join(ROOT, "SYS/hwmon0/temp1_input"))
        self.c.step()
        self.assertEqual(self.pwm()[0], "5")

    def test_crash_recovery(self):
        self.c.change({"fan": "off"})
        hw.Fans().release_all()  # what systemd runs after a crash
        self.assertEqual(self.pwm()[0], "5")

    def test_release_survives_a_processor_that_refuses(self):
        self.c.change({"fan": "off"})
        os.chmod(os.path.join(ROOT, "boost"), 0o444)
        argv, hw.sys.argv = hw.sys.argv, ["myai_hw.py", "--release"]
        try:
            hw.main()
        finally:
            hw.sys.argv = argv
            os.unlink(os.path.join(ROOT, "boost"))
        self.assertEqual(self.pwm()[0], "5")

    def test_history(self):
        path = os.path.join(ROOT, "STATE/history")
        if os.path.exists(path):
            os.unlink(path)
        self.c.step()
        self.c.step()  # nothing new, so nothing more is written
        self.c.change({"fan": "off"})
        with open(path) as f:
            lines = f.read().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertRegex(lines[1], r"fans=off cpu=40C rpm=900,900,900$")
        for i in range(400):
            hw.record(path, "x" * 60, keep=100)
        self.assertLess(os.path.getsize(path), 100 * 125)

    def test_boost_is_off_only_while_quiet(self):
        self.c.change({"fan": "off"})
        self.assertEqual(get("boost"), "0")
        self.c.change({"fan": "auto"})
        self.assertEqual(get("boost"), "1")

    def test_night(self):
        self.c.state["night"] = {"on": True, "from": "23:00", "to": "08:00"}
        at = lambda text: time.strptime(text, "%H:%M")
        self.assertEqual([self.c.is_night(at(t)) for t in ("22:59", "23:00", "03:00", "07:59", "08:00")], [False, True, True, True, False])
        self.c.is_night = lambda now=None: True
        self.c.step()
        self.assertEqual(self.pwm(), ("1", "0"))
        self.assertFalse(self.c.status()["lights"])
        self.c.change({"fan": "on"})  # choosing by hand wins until morning
        self.assertEqual(self.pwm(), ("1", "153"))
        with self.assertRaises(ValueError):
            self.c.change({"night": {"on": True, "from": "9pm", "to": "08:00"}})

    def test_lights(self):
        self.c.lights.apply(False)
        log = get("rgb.log")
        self.assertIn("--device 0 --mode Off", log)
        self.assertIn("--device 1 --mode Direct --color 000000", log)
        self.assertEqual(self.c.lights.devices, ["Board", "RAM"])
        self.assertEqual(self.c.state["light_modes"], {"Board": "Static", "RAM": "Color Cycle"})
        self.c.lights.apply(True)
        self.assertIn("--device 1 --mode Color Cycle", get("rgb.log"))
        json.dumps(self.c.status())


if __name__ == "__main__":
    unittest.main()
