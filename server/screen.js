// Remote control of the PC's real desktop (Xfce on X11).
// Each viewer gets its own x11vnc, joined to the page's WebSocket by a private
// socket. Nothing listens on the network, so the site's sign-in is the only way in.
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const DESKTOP = ['xfce4-session', 'xfwm4', 'xfdesktop', 'xfce4-panel'];
const MAX_VIEWERS = 4;

// Look through this user's own programs for the desktop they are signed in to.
export async function findDesktop(home) {
  let best = null, wayland = false;
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if ((await stat(`/proc/${pid}`)).uid !== process.getuid()) continue;
      const env = Object.fromEntries((await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0').map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)];
      }));
      if (env.WAYLAND_DISPLAY) { wayland = true; continue; }
      // ":0" is a screen on this PC. "localhost:10" would be forwarded over SSH.
      if (!/^:\d+(\.\d+)?$/.test(env.DISPLAY ?? '')) continue;
      const main = DESKTOP.includes((await readFile(`/proc/${pid}/comm`, 'utf8')).trim());
      if (!best || (main && !best.main)) best = { display: env.DISPLAY, auth: env.XAUTHORITY || join(home, '.Xauthority'), main };
      if (best.main) break;
    } catch { /* it ended, or isn't readable */ }
  }
  return { desktop: best, wayland };
}

const installed = async () => {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (await stat(join(dir, 'x11vnc')).catch(() => null)) return true;
  }
  return false;
};

export class Screen {
  constructor({ home }) {
    this.home = home;
    this.viewers = new Set();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false });
  }

  async status() {
    if (process.platform !== 'linux' || !await installed()) return { ready: false, reason: 'Screen sharing isn\'t installed. Run install.sh again on the PC.' };
    const { desktop, wayland } = await findDesktop(this.home);
    if (desktop) return { ready: true, desktop };
    return {
      ready: false,
      reason: wayland
        ? 'The desktop is using Wayland, which can\'t be shared. Sign out at the PC and pick “Xfce Session” on the sign-in screen.'
        : 'Nobody is signed in at the PC\'s desktop. Sign in there once, or turn on automatic sign-in: ./install.sh --auto-login',
    };
  }

  // A still picture of the desktop, as a JPEG.
  async capture() {
    const { ready, reason, desktop } = await this.status();
    if (!ready) throw new Error(reason);
    const dir = await mkdtemp(join(os.tmpdir(), 'myai-shot-'));
    try {
      const file = join(dir, 'screen.jpg');
      await promisify(execFile)('scrot', ['-q', '80', file], { timeout: 15_000, env: { ...process.env, DISPLAY: desktop.display, XAUTHORITY: desktop.auth } });
      return await readFile(file);
    } catch (err) {
      throw new Error(err.code === 'ENOENT' ? 'Taking screenshots isn\'t installed. Update MyAI on the PC.' : `The screenshot didn't work. ${err.stderr ?? err.message}`.trim());
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  // `allowed` is checked again while connected, so a changed password ends it.
  accept(req, socket, head, allowed) {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => ws.terminate());
      this.#share(ws, allowed).catch((err) => { console.error(err); ws.close(1011, 'Screen sharing failed.'); });
    });
  }

  async #share(ws, allowed) {
    const { ready, reason, desktop } = await this.status();
    if (!ready) return ws.close(1011, reason.slice(0, 120));
    if (this.viewers.size >= MAX_VIEWERS) return ws.close(1013, 'Too many viewers are connected.');
    const viewer = { ws, allowed };
    this.viewers.add(viewer);

    const dir = await mkdtemp(join(os.tmpdir(), 'myai-screen-'));
    let proc, errors = '';
    // x11vnc needs a real socket as its input, so make a private pair for it.
    const server = net.createServer({ pauseOnConnect: true }, (theirs) => {
      server.close();
      proc = spawn('x11vnc', ['-inetd', '-q', '-norc', '-nopw', '-shared', '-repeat', '-display', desktop.display, '-auth', desktop.auth], { stdio: [theirs, 'ignore', 'pipe'] });
      proc.stderr.on('data', (d) => { errors = (errors + d).slice(-2000); });
      proc.on('error', (err) => { errors += err.message; });
      proc.on('close', (code) => {
        if (code) console.error(`x11vnc stopped (${code}): ${errors.trim().split('\n').slice(-3).join(' | ')}`);
        ws.close();
      });
      theirs.destroy();
    });
    await new Promise((resolve, reject) => { server.once('error', reject).listen(join(dir, 's'), resolve); });
    const ours = net.connect(join(dir, 's'));
    const end = () => {
      if (!this.viewers.delete(viewer)) return;
      ours.destroy();
      server.close();
      proc?.kill();
      rm(dir, { recursive: true, force: true }).catch(() => {});
      ws.close();
    };
    ours.on('data', (data) => {
      ws.send(data, () => { if (ours.isPaused() && ws.bufferedAmount < 1e6) ours.resume(); });
      if (ws.bufferedAmount > 4e6) ours.pause();
    });
    ours.on('error', end);
    ours.on('close', end);
    ws.on('message', (data) => ours.write(data));
    ws.on('close', end);
    if (ws.readyState !== ws.OPEN) end();
  }

  check() {
    for (const { ws, allowed } of this.viewers) if (!allowed()) ws.close(1008, 'Please sign in again.');
  }

  close() {
    for (const { ws } of this.viewers) ws.terminate();
  }
}
