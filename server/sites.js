// Shows websites that run on this PC. Each one gets its own port here, so it is a
// separate origin from MyAI: its code can't use the site's API or read its pages.
import { execFile } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { basename, dirname, join, sep } from 'node:path';
import { sendFile } from './files.js';
import { HttpError, cookie } from './http.js';

const COOKIE = 'myai';
const run = (cmd, args) => new Promise((resolve) => { execFile(cmd, args, { timeout: 4000, maxBuffer: 4e6 }, (err, out) => resolve(out || '')); });
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];

export class Sites {
  constructor({ allowed, tls, ports, home, avoid = [] }) {
    Object.assign(this, { allowed, tls, ports, home, avoid });
    this.gates = [];
  }

  // Servers started by this user from inside a folder of theirs. Desktop programs
  // that happen to listen are left out, because they start in the home folder itself.
  async list() {
    const found = new Map();
    const add = (port, pid, name, cwd) => {
      if (port < 1024 || pid === process.pid || /^claude/i.test(name) || !cwd?.startsWith(this.home + sep) || cwd.includes(`${sep}.`)) return;
      if (!found.has(port)) found.set(port, { port, name, cwd });
    };
    if (process.platform === 'linux') {
      for (const line of (await run('ss', ['-ltnpH'])).split('\n')) {
        const [, , , local] = line.split(/\s+/);
        const who = /\(\("([^"]+)",pid=(\d+)/.exec(line);
        if (!who) continue;
        let cwd;
        try { cwd = readlinkSync(`/proc/${who[2]}/cwd`); } catch { continue; }
        add(Number(local.split(':').at(-1)), Number(who[2]), who[1], cwd);
      }
    } else {
      // For development on a Mac.
      let pid, name;
      const open = [];
      for (const line of (await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'])).split('\n')) {
        if (line[0] === 'p') pid = Number(line.slice(1));
        if (line[0] === 'c') name = line.slice(1);
        if (line[0] === 'n') open.push({ pid, name, port: Number(line.split(':').at(-1)) });
      }
      await Promise.all(open.map(async (o) => add(o.port, o.pid, o.name, /\nn(.+)/.exec(await run('lsof', ['-a', '-p', String(o.pid), '-d', 'cwd', '-Fn']))?.[1])));
    }
    return [...found.values()].sort((a, b) => a.port - b.port);
  }

  async open({ port, file }) {
    let target, path = '/';
    if (file) {
      const real = await realpath(file);
      if (!(await stat(real)).isFile()) throw new HttpError(400, 'That is not a page.');
      target = { folder: dirname(real) };
      path = `/${encodeURIComponent(basename(real))}`;
    } else {
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || this.avoid.includes(port) || this.gates.some((g) => g.port === port)) throw new HttpError(400, 'That port can\'t be shown.');
      if (!await answers(port)) throw new HttpError(409, `Nothing is answering on port ${port} yet.`);
      target = { port };
    }
    const same = (g) => g.target.port === target.port && g.target.folder === target.folder;
    let gate = this.gates.find(same);
    if (!gate && this.gates.length < this.ports.length) {
      gate = await this.#listen(this.ports[this.gates.length]);
      this.gates.push(gate);
    }
    // All in use: the one opened longest ago makes room.
    gate ??= this.gates.reduce((a, b) => (a.used < b.used ? a : b));
    if (!same(gate)) gate.sockets.forEach((s) => s.destroy());
    gate.target = target;
    gate.used = performance.now();
    return { gate: gate.port, path };
  }

  #listen(port) {
    const gate = { target: {}, used: 0, sockets: new Set() };
    const handler = (req, res) => {
      this.#serve(gate, req, res).catch((err) => {
        if (res.headersSent) return res.destroy();
        const status = err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 404 : err.status ?? 502;
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(status === 404 ? 'Not found.' : err.status ? err.message : 'This site isn\'t running right now. Ask Claude to start it again.');
      });
    };
    const server = this.tls ? https.createServer(this.tls, handler) : http.createServer(handler);
    server.on('upgrade', (req, socket, head) => this.#upgrade(gate, req, socket, head));
    server.on('connection', (s) => { gate.sockets.add(s); s.on('close', () => gate.sockets.delete(s)); });
    gate.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', (err) => reject(new HttpError(500, `Port ${port} couldn't be opened for previews (${err.code}).`)));
      server.listen(port, this.tls ? undefined : '127.0.0.1', () => {
        gate.port = server.address().port;
        resolve(gate);
      });
    });
  }

  #check(req) {
    // Pages elsewhere on the internet may not reach in, even while you're signed in.
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Blocked a request from another site.');
    if (!this.allowed(cookie(req, COOKIE))) throw new HttpError(401, 'Sign in to MyAI first, then reload this page.');
  }

  // The site must never see the sign-in, and should think it is on plain localhost.
  #headers(req, port) {
    const headers = { ...req.headers, host: `localhost:${port}` };
    const rest = (req.headers.cookie ?? '').split(';').filter((c) => c.split('=')[0].trim() !== COOKIE).join(';').trim();
    if (rest) headers.cookie = rest; else delete headers.cookie;
    for (const name of ['origin', 'referer']) {
      try {
        const from = new URL(headers[name]);
        if (from.host === req.headers.host) headers[name] = headers[name].replace(from.origin, `http://localhost:${port}`);
      } catch { /* not sent */ }
    }
    return headers;
  }

  async #serve(gate, req, res) {
    this.#check(req);
    const { port, folder } = gate.target;
    if (folder) return this.#file(folder, req, res);
    const headers = this.#headers(req, port);
    for (const h of HOP) delete headers[h];
    await new Promise((resolve, reject) => {
      const up = http.request({ host: 'localhost', port, method: req.method, path: req.url, headers }, (from) => {
        const out = { ...from.headers };
        for (const h of HOP) delete out[h];
        // It is shown in a frame on MyAI's own page.
        delete out['x-frame-options'];
        if (out['content-security-policy']) out['content-security-policy'] = String(out['content-security-policy']).split(';').filter((d) => !/^\s*frame-ancestors\b/i.test(d)).join(';');
        if (out.location) out.location = out.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1):${port}(?=/|$)`), '') || '/';
        const cookies = (from.headers['set-cookie'] ?? []).filter((c) => c.split('=')[0].trim() !== COOKIE);
        if (cookies.length) out['set-cookie'] = cookies; else delete out['set-cookie'];
        res.writeHead(from.statusCode, out);
        from.pipe(res);
        from.on('error', () => res.destroy());
        from.on('end', resolve);
      });
      up.on('error', reject);
      res.on('close', () => { up.destroy(); resolve(); });
      req.pipe(up);
    });
  }

  async #file(folder, req, res) {
    if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Not allowed.');
    let path;
    try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { throw new HttpError(400, 'Bad address.'); }
    if (path.includes('\0') || path.split('/').some((p) => p.startsWith('.'))) throw new HttpError(404, 'Not found.');
    let file = await realpath(join(folder, path));
    if ((await stat(file)).isDirectory()) file = await realpath(join(file, 'index.html'));
    // Links may not lead out of the folder.
    if (!file.startsWith(folder === sep ? sep : folder + sep)) throw new HttpError(404, 'Not found.');
    await sendFile(req, res, file, { web: true });
  }

  #upgrade(gate, req, socket, head) {
    socket.on('error', () => socket.destroy());
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    try { this.#check(req); } catch { return refuse('403 Forbidden'); }
    let from;
    try { from = new URL(req.headers.origin).host; } catch { /* missing */ }
    if (from !== req.headers.host) return refuse('403 Forbidden');
    const { port } = gate.target;
    if (!port) return refuse('404 Not Found');
    const up = http.request({ host: 'localhost', port, path: req.url, headers: { ...this.#headers(req, port), connection: 'Upgrade', upgrade: req.headers.upgrade } });
    up.on('upgrade', (answer, other, first) => {
      const lines = [];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (first.length) socket.write(first);
      if (head.length) other.write(head);
      other.pipe(socket).pipe(other);
      other.on('error', () => socket.destroy());
      socket.on('close', () => other.destroy());
    });
    up.on('response', () => refuse('502 Bad Gateway'));
    up.on('error', () => refuse('502 Bad Gateway'));
    up.end();
  }

  close() {
    for (const g of this.gates) { g.server.close(); g.sockets.forEach((s) => s.destroy()); }
  }
}

const answers = (port) => new Promise((resolve) => {
  const req = http.get({ host: 'localhost', port, path: '/', timeout: 15_000 }, (res) => { res.destroy(); resolve(true); });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(false));
});
