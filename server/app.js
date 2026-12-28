import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Admin } from './admin.js';
import { Auth } from './auth.js';
import { Bridge } from './bridge.js';
import { Files, kindOf } from './files.js';
import { hardware } from './hardware.js';
import { HttpError, cookie, json, readJson } from './http.js';
import { Projects } from './projects.js';
import { EFFORTS, MODES, Runner } from './runner.js';
import { Screen } from './screen.js';
import { Sites } from './sites.js';
import { Store, openRequests } from './store.js';
import { Terminals } from './terminals.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = {
  '/vendor/xterm.mjs': '@xterm/xterm/lib/xterm.mjs',
  '/vendor/xterm.css': '@xterm/xterm/css/xterm.css',
  '/vendor/addon-fit.mjs': '@xterm/addon-fit/lib/addon-fit.mjs',
  '/vendor/marked.js': 'marked/lib/marked.esm.js',
  '/vendor/purify.js': 'dompurify/dist/purify.es.mjs',
};
const NOVNC = /^\/vendor\/novnc\/((?:core|vendor)\/[\w/-]+\.js)$/;
const PAGES = ['/index.html', '/app.js', '/panel.js', '/style.css', '/icon.svg'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const SECURITY = {
  // img-src has no outside hosts, so a reply can't leak data through an image link.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; font-src 'self' data:; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};
const COOKIE = 'myai';
const FS_ERRORS = { ENOENT: [404, 'That file or folder doesn\'t exist.'], EACCES: [403, 'You don\'t have permission for that.'], EPERM: [403, 'You don\'t have permission for that.'], ENOTDIR: [400, 'That is not a folder.'], EISDIR: [400, 'That is a folder.'], ENOSPC: [507, 'The disk is full.'], EROFS: [403, 'That disk is read-only.'] };

// The site's own files, compressed once and kept until they change.
const kept = new Map();
async function packed(file) {
  const { mtimeMs, size } = await stat(file), had = kept.get(file);
  if (had?.mtimeMs === mtimeMs && had.size === size) return had;
  const data = await readFile(file);
  const made = { mtimeMs, size, data, small: await promisify(gzip)(data), tag: `W/"${createHash('sha256').update(data).digest('base64url').slice(0, 22)}"` };
  kept.set(file, made);
  return made;
}

export function createApp({ dataDir, home = os.homedir(), workspace = join(home, 'myai-workspace'), query, secure = true, tls, sitePorts = [0, 0, 0], ownPorts = [], admin = new Admin(), capture }) {
  mkdirSync(workspace, { recursive: true });
  const auth = new Auth(dataDir);
  const store = new Store(dataDir);
  const files = new Files(home);
  const clients = new Set();

  // Every open page has one event stream. An agent only hears about connected chats.
  const emit = (message) => {
    const data = `data: ${JSON.stringify(message)}\n\n`;
    for (const client of clients) {
      if (client.role === 'agent') {
        if (message.type.startsWith('term')) continue;
        if (message.chat && store.get(message.chat)?.kind !== 'bridge') continue;
      }
      // A page that stopped reading would pile up memory. Drop it; it reconnects.
      if (client.res.writableLength > 8 * 1024 * 1024) client.res.destroy();
      else client.res.write(data);
    }
  };

  const projects = new Projects({ store, workspace, files });
  const sites = new Sites({ allowed: (token) => auth.verify(token) === 'user', tls, ports: sitePorts, home, avoid: ownPorts });
  const inFolder = (cwd, path) => files.path(/^[~/]/.test(path) ? path : join(cwd, path));
  const show = {
    async file(cwd, path) {
      const full = inFolder(cwd, path);
      if (!(await stat(full)).isFile()) throw new Error('That is not a file.');
      return { t: 'show', path: full, kind: kindOf(full) };
    },
    async site(cwd, { port, path }) {
      if (path) {
        const full = inFolder(cwd, path);
        if (kindOf(full) !== 'html') throw new Error('Give the path of an HTML file.');
        await sites.open({ file: full });
        return { t: 'site', path: full };
      }
      await sites.open({ port });
      return { t: 'site', port };
    },
  };
  const screen = new Screen({ home });
  const runner = new Runner({ store, emit, query, workspace, dataDir, show, admin, capture: capture ?? (() => screen.capture()) });
  const bridge = new Bridge({ store, emit });
  const terminals = new Terminals({ emit, home });

  const view = (chat) => ({
    id: chat.id, title: chat.title, kind: chat.kind, updated: chat.updated, cwd: chat.cwd || workspace, mode: chat.mode || 'default', model: chat.model || '', effort: chat.effort || '', context: chat.context ?? null, pinned: Boolean(chat.pinned),
    ...(chat.kind === 'bridge' ? { online: bridge.online(chat.id) } : runner.state(chat.id)),
  });
  const chatFor = (id, role) => {
    const chat = store.get(id);
    if (!chat || (role === 'agent' && chat.kind !== 'bridge')) throw new HttpError(404, 'That chat doesn\'t exist.');
    return chat;
  };
  const settings = async (body) => {
    const out = {};
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'Give the chat a name.');
      out.title = body.title.trim().slice(0, 80);
    }
    if (body.pinned !== undefined) out.pinned = body.pinned === true;
    if (body.mode !== undefined) {
      if (!MODES.includes(body.mode)) throw new HttpError(400, 'Unknown permission mode.');
      out.mode = body.mode;
    }
    if (body.model !== undefined) {
      if (typeof body.model !== 'string' || !/^[\w.:[\]-]{0,80}$/.test(body.model)) throw new HttpError(400, 'Unknown model.');
      out.model = body.model;
    }
    if (body.effort !== undefined) {
      if (!EFFORTS.includes(body.effort)) throw new HttpError(400, 'Unknown effort.');
      out.effort = body.effort;
    }
    if (body.cwd !== undefined) {
      out.cwd = files.path(body.cwd || workspace);
      if (!(await stat(out.cwd)).isDirectory()) throw new HttpError(400, 'That is not a folder.');
    }
    return out;
  };

  const routes = [
    ['GET', '/api/me', 'any', ({ role }) => ({ role, home, workspace, host: os.hostname() })],

    ['GET', '/api/chats', 'any', ({ role }) => store.list().filter((c) => role === 'user' || c.kind === 'bridge').map(view)],
    ['POST', '/api/chats', 'user', async ({ body }) => {
      const chat = store.create({ kind: body.kind === 'bridge' ? 'bridge' : 'local', mode: 'auto', ...await settings(body) });
      emit({ type: 'chats' });
      return view(chat);
    }],
    ['GET', '/api/search', 'any', ({ search, role }) => {
      const words = (search.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      return store.list().filter((c) => role === 'user' || c.kind === 'bridge').filter((c) => {
        const text = `${c.title}\n${store.events(c.id).filter((e) => e.t === 'user' || e.t === 'text').map((e) => e.text).join('\n')}`.toLowerCase();
        return words.every((w) => text.includes(w));
      }).map((c) => c.id);
    }],
    ['GET', '/api/chats/:id', 'any', ({ params, role }) => {
      const chat = chatFor(params.id, role);
      const events = store.events(chat.id);
      return { ...view(chat), events, open: [...openRequests(events).keys()] };
    }],
    ['PATCH', '/api/chats/:id', 'user', async ({ params, body }) => {
      const chat = chatFor(params.id, 'user');
      const next = await settings(body);
      // Claude Code keeps sessions per folder, so a new folder means a new session.
      if (next.cwd && next.cwd !== (chat.cwd || workspace)) {
        if (runner.state(chat.id).running) throw new HttpError(409, 'Stop Claude first.');
        await runner.close(chat.id);
        for (const key of ['sessionId', 'resumeAt', 'last', 'context']) delete chat[key];
        for (const e of store.events(chat.id)) if (e.t === 'user') delete e.uuid;
        store.rewrite(chat);
      } else await runner.apply(chat, next);
      Object.assign(chat, next);
      store.save(chat);
      emit({ type: 'chats' });
      return view(chat);
    }],
    ['DELETE', '/api/chats/:id', 'user', ({ params }) => {
      const chat = chatFor(params.id, 'user');
      if (runner.state(chat.id).running) throw new HttpError(409, 'Stop Claude first.');
      runner.forget(chat.id);
      store.remove(chat.id);
      emit({ type: 'chats' });
      return {};
    }],
    ['POST', '/api/chats/:id/send', 'user', ({ params, body }) => {
      const chat = chatFor(params.id, 'user');
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const attached = Array.isArray(body.files) ? body.files.filter((f) => typeof f === 'string') : [];
      if (!text && !attached.length) throw new HttpError(400, 'The message is empty.');
      if (chat.title === 'New chat' && text) {
        chat.title = text.split('\n')[0].slice(0, 60);
        emit({ type: 'chats' });
        if (chat.kind === 'local') runner.name(chat, text);
      }
      (chat.kind === 'bridge' ? bridge : runner).send(chat, text, attached, body.now === true);
      return {};
    }],
    ['POST', '/api/chats/:id/unsend', 'user', ({ params, body }) => runner.unsend(chatFor(params.id, 'user'), body.uuid)],
    ['POST', '/api/chats/:id/resolve', 'user', async ({ params, body }) => {
      const chat = chatFor(params.id, 'user');
      if (!['allow', 'always', 'deny'].includes(body.decision)) throw new HttpError(400, 'Unknown decision.');
      const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
      const done = await (chat.kind === 'bridge' ? bridge : runner).answer(chat, body.id, { ...body, answers });
      if (!done) throw new HttpError(409, 'That was already answered, or Claude has stopped.');
      return {};
    }],
    ['POST', '/api/chats/:id/stop', 'user', ({ params }) => { runner.stop(chatFor(params.id, 'user').id); return {}; }],
    ['POST', '/api/chats/:id/stop-task', 'user', async ({ params, body }) => { await runner.stopTask(chatFor(params.id, 'user').id, String(body.task)); return {}; }],
    ['POST', '/api/chats/:id/rewind', 'user', ({ params, body }) => runner.rewind(chatFor(params.id, 'user'), body.seq, body.files === true)],
    ['GET', '/api/claude', 'user', () => ({ ...runner.offers, limits: runner.limits })],

    ['GET', '/api/projects', 'user', () => projects.list()],
    ['POST', '/api/projects', 'user', ({ body }) => projects.create(body)],
    ['GET', '/api/find', 'user', ({ search }) => projects.find(search.get('cwd') || workspace, search.get('q'))],
    ['GET', '/api/changes', 'user', ({ search }) => projects.changes(search.get('cwd') || workspace)],
    ['POST', '/api/changes/track', 'user', ({ body }) => projects.track(body.cwd)],
    ['POST', '/api/changes/commit', 'user', ({ body }) => projects.commit(body.cwd, body.message)],
    ['POST', '/api/changes/undo', 'user', ({ body }) => projects.undo(body.cwd, body.path)],

    ['GET', '/api/sites', 'user', () => sites.list()],
    ['POST', '/api/sites', 'user', ({ body }) => sites.open(body.path ? { file: files.path(body.path) } : { port: body.port })],

    ['POST', '/api/bridge/connect', 'agent', ({ body }) => view(bridge.connect(body.name))],
    ['POST', '/api/bridge/:id/say', 'agent', ({ params, body }) => ({ seq: bridge.say(bridge.chat(params.id), body.text).seq })],
    ['POST', '/api/bridge/:id/ask', 'agent', ({ params, body }) => ({ question_id: bridge.ask(bridge.chat(params.id), body.questions).id })],
    ['POST', '/api/bridge/:id/wait', 'agent', async ({ params, body, signal }) => ({
      messages: await bridge.wait(bridge.chat(params.id), { ack: body.ack, timeout: Math.min(Math.max(Number(body.timeout) || 0, 0), 55), signal }),
    })],

    ['GET', '/api/files', 'user', ({ search }) => files.list(search.get('path'))],
    ['GET', '/api/files/read', 'user', ({ search }) => files.read(search.get('path'))],
    ['POST', '/api/files/check', 'user', ({ body }) => files.check(body.cwd || workspace, body.names)],
    ['POST', '/api/files/write', 'user', ({ body }) => files.write(body.path, body.text, body.mtime)],
    ['POST', '/api/files/mkdir', 'user', ({ body }) => files.mkdir(body.path)],
    ['POST', '/api/files/move', 'user', ({ body }) => files.move(body.from, body.to)],
    ['POST', '/api/files/trash', 'user', ({ body }) => files.remove(body.path)],
    ['PUT', '/api/files/upload', 'user', ({ search, req }) => files.upload(search.get('dir') || join(workspace, 'uploads'), search.get('name'), req)],
    ['GET', '/api/files/download', 'user', async ({ search, req, res }) => { await files.download(search.get('path'), res, search.has('inline'), req); }],

    ['GET', '/api/files/preview', 'user', async ({ search, res }) => { await files.preview(search.get('path'), res); }],

    ['GET', '/api/screen', 'user', async () => {
      const { ready, reason } = await screen.status();
      return { ready, reason };
    }],

    ['GET', '/api/terminals', 'user', () => terminals.list()],
    ['POST', '/api/terminals', 'user', ({ body }) => terminals.create(body)],
    ['GET', '/api/terminals/:id', 'user', ({ params }) => terminals.snapshot(params.id)],
    ['POST', '/api/terminals/:id/input', 'user', ({ params, body }) => { terminals.input(params.id, body.data); return {}; }],
    ['POST', '/api/terminals/:id/resize', 'user', ({ params, body }) => { terminals.resize(params.id, body.cols, body.rows); return {}; }],
    ['DELETE', '/api/terminals/:id', 'user', ({ params }) => { terminals.close(params.id); return {}; }],

    ['GET', '/api/system', 'user', () => systemInfo(home)],
    ['GET', '/api/update', 'user', () => admin.news()],
    ['GET', '/api/update/progress', 'user', () => admin.progress()],
    ['POST', '/api/update', 'user', ({ body }) => admin.update(body.password, os.userInfo().username)],
    ['GET', '/api/hardware', 'user', () => hardware()],
    ['POST', '/api/hardware', 'user', ({ body }) => hardware(body)],
  ].map(([method, path, role, handler]) => ({
    method, role, handler, pattern: new RegExp(`^${path.replace(/:(\w+)/g, '(?<$1>[\\w-]+)')}$`),
  }));

  async function login(req, res) {
    const ip = req.socket.remoteAddress;
    const wait = auth.retryAfter(ip);
    if (wait) throw new HttpError(429, `Too many tries. Wait ${wait} seconds.`, { 'Retry-After': wait });
    const { password } = await readJson(req, 4096);
    // Count the try before checking, so parallel guesses can't slip past the limit.
    auth.recordFailure(ip);
    const role = typeof password === 'string' ? await auth.check(password) : null;
    if (!role) {
      if (!auth.hasPassword('user')) throw new HttpError(503, 'No password is set yet. On the PC, run: myai set-password user');
      throw new HttpError(401, 'Wrong password.');
    }
    auth.clearFailures(ip);
    const { token, maxAge } = auth.issue(role);
    json(res, 200, { role }, { 'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}` });
  }

  function stream(req, res, role) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    const client = { res, role, token: cookie(req, COOKIE) };
    clients.add(client);
    res.on('close', () => clients.delete(client));
  }
  const beat = setInterval(() => {
    screen.check();
    for (const c of clients) {
      // Also ends streams whose password has been changed.
      if (auth.verify(c.token) !== c.role) c.res.end();
      else c.res.write(': ping\n\n');
    }
  }, 20_000);
  beat.unref();

  async function handle(req, res) {
    for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;

    if (!path.startsWith('/api/')) return asset(req, res, path);
    // Sites shown in the preview share this host name, so their requests carry the
    // sign-in. Browsers say where a request comes from; only this page's own count.
    if (['same-site', 'cross-site'].includes(req.headers['sec-fetch-site'])) throw new HttpError(403, 'Blocked a request from another site.');

    // Only this site's own pages (or a non-browser client) may change things.
    const { origin, host } = req.headers;
    if (req.method !== 'GET' && origin) {
      let from;
      try { from = new URL(origin).host; } catch { /* "null" */ }
      if (from !== host) throw new HttpError(403, 'Blocked a request from another site.');
    }
    if (path === '/api/login' && req.method === 'POST') return login(req, res);
    if (path === '/api/logout' && req.method === 'POST') {
      return json(res, 200, {}, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}` });
    }

    const role = auth.verify(cookie(req, COOKIE));
    if (!role) throw new HttpError(401, 'Please sign in.');
    if (path === '/api/events' && req.method === 'GET') return stream(req, res, role);

    for (const route of routes) {
      const match = route.method === req.method && route.pattern.exec(path);
      if (!match) continue;
      if (route.role !== 'any' && route.role !== role) throw new HttpError(403, 'This sign-in can\'t do that.');
      const closed = new AbortController();
      res.on('close', () => closed.abort());
      const body = ['POST', 'PATCH'].includes(req.method) ? await readJson(req) : undefined;
      const result = await route.handler({ req, res, role, body, params: match.groups ?? {}, search: url.searchParams, signal: closed.signal });
      if (!res.headersSent && !res.destroyed) json(res, 200, result);
      return;
    }
    throw new HttpError(404, 'Not found.');
  }

  async function asset(req, res, path) {
    if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Not allowed.');
    const page = path === '/' ? '/index.html' : path;
    const novnc = NOVNC.exec(page)?.[1];
    const file = PAGES.includes(page) ? join(ROOT, 'public', page)
      : novnc ? join(ROOT, 'node_modules/@novnc/novnc', novnc)
        : VENDOR[page] && join(ROOT, 'node_modules', VENDOR[page]);
    if (!file) throw new HttpError(404, 'Not found.');
    const { data, small, tag } = await packed(file);
    const name = /^[\w.-]+/.exec(req.headers.host ?? '')?.[0];
    if (page === '/index.html' && name) res.setHeader('Content-Security-Policy', SECURITY['Content-Security-Policy'].replace("frame-src 'self'", `frame-src 'self' ${secure ? 'https' : 'http'}://${name}:*`));
    // The browser keeps its copy, and only asks whether it is still the newest.
    const headers = { ETag: tag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
    if (req.headers['if-none-match'] === tag) return res.writeHead(304, headers).end();
    const zip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '') && small.length < data.length, body = zip ? small : data;
    res.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)], 'Content-Length': body.length, ...(zip && { 'Content-Encoding': 'gzip' }) });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }

  return {
    auth, store,
    handler(req, res) {
      handle(req, res).catch((err) => {
        const known = err instanceof HttpError ? [err.status, err.message] : FS_ERRORS[err.code];
        if (!known && !res.destroyed) console.error(err);
        if (res.headersSent) return res.destroy();
        const [status, message] = known ?? [500, 'Something went wrong on the PC. See: journalctl -u myai'];
        // The rest of an unread upload would be taken for the next request.
        if (!req.complete) res.setHeader('Connection', 'close');
        json(res, status, { error: message }, err.headers);
      });
    },
    // The screen is the only thing that uses a WebSocket.
    upgrade(req, socket, head) {
      socket.on('error', () => socket.destroy());
      const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      const token = cookie(req, COOKIE);
      let from;
      try { from = new URL(req.headers.origin).host; } catch { /* missing */ }
      // Browsers let any site open WebSockets, so the origin must match exactly.
      if (from !== req.headers.host) return refuse('403 Forbidden');
      if (req.url !== '/api/screen/connect') return refuse('404 Not Found');
      if (auth.verify(token) !== 'user') return refuse('401 Unauthorized');
      screen.accept(req, socket, head, () => auth.verify(token) === 'user');
    },
    close() {
      clearInterval(beat);
      screen.close();
      sites.close();
      runner.stopAll();
      bridge.close();
      terminals.closeAll();
      for (const { res } of clients) res.end();
    },
  };
}

let lastCpu = os.cpus();
async function systemInfo(home) {
  const now = os.cpus();
  let busy = 0, total = 0;
  now.forEach((cpu, i) => {
    for (const [k, v] of Object.entries(cpu.times)) {
      const d = v - (lastCpu[i]?.times[k] ?? 0);
      total += d;
      if (k !== 'idle') busy += d;
    }
  });
  lastCpu = now;
  // MemAvailable counts cache as free, which is what people expect to see.
  const meminfo = await readFile('/proc/meminfo', 'utf8').catch(() => '');
  const available = Number(/MemAvailable:\s+(\d+)/.exec(meminfo)?.[1]) * 1024 || os.freemem();
  const disk = await statfs(home);
  const gpu = await new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], { timeout: 3000 }, (err, out) => {
      if (err) return resolve(null);
      const [name, use, used, size, temp] = out.trim().split('\n')[0].split(', ');
      resolve({ name, use: Number(use), used: used * 2 ** 20, total: size * 2 ** 20, temp: Number(temp) });
    });
  });
  return {
    host: os.hostname(), cpu: { name: now[0]?.model ?? 'CPU', cores: now.length, use: total ? Math.round((100 * busy) / total) : 0 },
    memory: { used: os.totalmem() - available, total: os.totalmem() },
    disk: { used: (disk.blocks - disk.bfree) * disk.bsize, total: disk.blocks * disk.bsize },
    uptime: os.uptime(), gpu,
  };
}
