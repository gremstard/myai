// A pretend PC. It answers the site's own requests with made-up data, so the
// real interface can be tried without a server. Nothing here is saved or sent.
// Some viewers block browser storage, or quietly ignore it. Then keep it in memory instead.
for (const name of ['localStorage', 'sessionStorage']) {
  try { globalThis[name].setItem('test', '1'); if (globalThis[name].getItem('test') !== '1') throw new Error('ignored'); globalThis[name].removeItem('test'); } catch {
    const kept = new Map();
    Object.defineProperty(globalThis, name, { configurable: true, value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, String(v)); }, removeItem: (k) => { kept.delete(k); }, clear: () => kept.clear() } });
  }
}

const HOME = '/home/sam', WORK = `${HOME}/myai-workspace`;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const now = Date.now(), MIN = 60_000;
const uid = () => Math.random().toString(36).slice(2, 10);
let signedIn = true, listeners = new Set();
const emit = (m) => { for (const l of listeners) l.onmessage?.({ data: JSON.stringify(m) }); };

// ----- files -----
const PAGE = `<!doctype html><meta charset="utf-8"><title>Reading list</title><style>body{font:17px/1.5 system-ui;margin:0;background:#fdf6e9;color:#33261d}main{max-width:520px;margin:auto;padding:40px 20px}li{padding:10px 0;border-bottom:1px solid #e5d7bd;cursor:pointer;list-style:none}ul{padding:0}.done{opacity:.45;text-decoration:line-through}</style><main><h1>Reading list</h1><p>Click a book when you finish it.</p><ul><li>The Left Hand of Darkness<li>Piranesi<li>A Short History of Nearly Everything</ul></main><script>document.querySelectorAll('li').forEach(l=>l.onclick=()=>l.classList.toggle('done'))<\/script>`;
const fs = new Map([
  [`${HOME}/.claude/CLAUDE.md`, '# Instructions for Claude\n\nKeep answers short. Ask before deleting anything.\n'],
  [`${HOME}/Documents/budget.csv`, 'month,rent,food\nOct,900,310\nNov,900,284\nDec,900,342\n'],
  [`${HOME}/Pictures/beach.png`, null],
  [`${WORK}/reading-list/index.html`, PAGE],
  [`${WORK}/reading-list/README.md`, '# Reading list\n\nOne page. Open `index.html`.\n'],
  [`${WORK}/reading-list/cover.png`, null],
  [`${WORK}/backup.sh`, '#!/bin/bash\nset -euo pipefail\nrsync -a --delete ~/Documents/ /mnt/backup/Documents/\necho "Backup done: $(date)"\n'],
  [`${WORK}/notes.txt`, 'Things to ask Claude:\n- sort the photos by year\n- check why backups were slow\n'],
]);
const dirs = new Set(['/', '/home', HOME, WORK, `${HOME}/.claude`, `${HOME}/Documents`, `${HOME}/Downloads`, `${HOME}/Pictures`, `${WORK}/uploads`, `${WORK}/reading-list`, `${WORK}/weather`]);
const LIST = `${WORK}/reading-list`;
const kind = (p) => (dirs.has(p) ? 'folder' : fs.get(p) === null ? 'image' : p.endsWith('.html') ? 'html' : 'file');
const parent = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
const abs = (p) => (!p ? HOME : p.replace(/^~/, HOME).replace(/(.)\/+$/, '$1'));
const children = (d) => [...dirs, ...fs.keys()].filter((p) => p !== '/' && parent(p) === d);
const missing = () => { throw Object.assign(new Error('That file or folder doesn\'t exist.'), { status: 404 }); };

// ----- chats -----
let seq = 0;
const ev = (t, rest, ago = 0) => ({ seq: seq += 1, at: now - ago * MIN, t, ...rest });
const chats = [
  { id: 'c1', title: 'Make me a reading list page', kind: 'local', pinned: true, cwd: LIST, context: 9, updated: now - 12 * MIN, events: [
    ev('user', { uuid: 'u1', text: 'Make me a small web page for my reading list, where I can tick off books.' }, 15),
    ev('thinking', { text: 'A single HTML file is enough. Clicking a book should cross it out. No libraries needed.' }, 15),
    ev('ask', { id: 'a1', questions: [{ question: 'Which style do you like?', options: [{ label: 'Warm and papery' }, { label: 'Plain white' }] }] }, 14),
    ev('resolve', { id: 'a1', decision: 'answered', answers: { 'Which style do you like?': 'Warm and papery' } }, 14),
    ev('tool', { id: 't1', name: 'Write', input: { file_path: `${LIST}/index.html`, content: PAGE } }, 13),
    ev('result', { id: 't1', text: 'File created successfully.' }, 13),
    ev('tool', { id: 't3', name: 'Edit', input: { file_path: `${LIST}/index.html`, old_string: '<h1>Books</h1>\n<p>My books</p>', new_string: '<h1>Reading list</h1>\n<p>Click a book when you finish it.</p>' } }, 13),
    ev('result', { id: 't3', text: 'ok' }, 13),
    ev('site', { path: `${LIST}/index.html` }, 13),
    ev('text', { text: `It's ready. The page is \`index.html\`, and I made \`cover.png\` for the top. Click either one to open it.\n\nTo add a book, copy one of these lines:\n\n\`\`\`html\n<li>Name of the book\n\`\`\`\n\nOr just tell me the title.` }, 12),
  ] },
  { id: 'c2', title: 'Terminal Claude', kind: 'bridge', online: true, updated: now - 40 * MIN, events: [
    ev('text', { text: 'Connected from the laptop\'s terminal. What should I do?' }, 45),
    ev('user', { text: 'Run the tests in the weather project and tell me what breaks.' }, 44),
    ev('text', { text: 'Two of 31 tests fail, both in `forecast.test.js`. They expect Celsius, but the new code returns Fahrenheit.\n\nWant me to fix the code or the tests?' }, 40),
  ] },
  { id: 'c3', title: 'Why were backups slow?', kind: 'local', updated: now - 1500 * MIN, events: [
    ev('user', { text: 'Last night\'s backup took two hours. Why?' }, 1505),
    ev('tool', { id: 't2', name: 'Bash', input: { command: 'journalctl -u backup --since yesterday | tail -20' } }, 1503),
    ev('result', { id: 't2', text: 'sent 48,113,204,511 bytes  received 9,204 bytes\nBackup done' }, 1503),
    ev('text', { text: 'It copied **48 GB** instead of the usual 1 to 2 GB, because a video folder was moved. Tonight should be back to normal.\n\n| Night | Copied | Time |\n|---|---|---|\n| Tuesday | 1.4 GB | 4 min |\n| Wednesday | 48 GB | 2 h 6 min |' }, 1500),
  ] },
].map((c) => ({ mode: 'auto', model: '', effort: '', context: 14, background: [], cwd: WORK, pinned: false, running: false, partial: '', ...c }));
const view = ({ events, ...c }) => c;
const chatOf = (id) => chats.find((c) => c.id === id) ?? missing();
function log(chat, t, rest) {
  const event = { ...ev(t, rest), at: Date.now() };
  chat.events.push(event);
  chat.updated = event.at;
  emit({ type: 'event', chat: chat.id, event });
  return event;
}
const waiting = new Map();
const request = (chat, t, rest) => new Promise((resolve) => { const id = uid(); waiting.set(id, resolve); log(chat, t, { id, ...rest }); });
async function speak(chat, text) {
  chat.partial = '';
  for (const word of text.split(/(?<=\s)/)) {
    if (chat.stopped) return;
    chat.partial += word;
    emit({ type: 'delta', chat: chat.id, text: word });
    await wait(26);
  }
  chat.partial = '';
  log(chat, 'text', { text });
}
let changed = [
  { path: 'README.md', state: 'changed', diff: '@@ -1,3 +1,3 @@\n # Reading list\n \n-Open the page.\n+One page. Open `index.html`.' },
  { path: 'index.html', state: 'new', untracked: true, diff: `@@ -0,0 +1,4 @@\n+<h1>Reading list</h1>\n+<p>Click a book when you finish it.</p>\n+<ul>\n+<li>Piranesi` },
];
let turn = 0;
async function pretend(chat, text) {
  if (chat.kind === 'bridge') { await wait(1200); log(chat, 'text', { text: 'Got it. (This is the demo, so no Claude is really connected.)' }); return; }
  chat.running = true; chat.stopped = false;
  emit({ type: 'state', chat: chat.id, running: true });
  const steps = [async () => {
    await speak(chat, 'I\'ll check how full the disk is first.');
    const command = 'df -h /home', id = uid();
    log(chat, 'tool', { id, name: 'Bash', input: { command } });
    const a = chat.mode !== 'default' ? { decision: 'allow' } : await request(chat, 'perm', { tool: 'Bash', input: { command }, canAlways: true });
    if (chat.stopped) return;
    if (a.decision === 'deny') return speak(chat, 'Okay, I won\'t run that.');
    log(chat, 'result', { id, text: 'Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p2  931G  214G  670G  25% /' });
    await speak(chat, 'You have **670 GB** free, so there\'s plenty of room. Your biggest photo is `~/Pictures/beach.png`.\n\nThis is a scripted reply. On your PC, the real Claude answers here. Send another message to see it ask you a question. Choose “Ask before acting” below to see it ask for permission.');
  }, async () => {
    const a = await request(chat, 'ask', { questions: [{ question: 'How should I sort your photos?', options: [{ label: 'By year', description: 'One folder per year' }, { label: 'By place', description: 'Uses the location saved in each photo' }] }, { question: 'What about duplicates?', multiSelect: true, options: [{ label: 'Move them to a folder' }, { label: 'List them for me' }] }] });
    if (chat.stopped) return;
    await speak(chat, a.answers ? `Thanks. I'd go with **${Object.values(a.answers).join('** and **')}**.\n\nThis is a scripted reply, so no photos were harmed.` : 'No problem, I\'ll leave the photos as they are.');
  }];
  await wait(500);
  await steps[turn % 2]();
  turn += 1;
  chat.running = false;
  emit({ type: 'state', chat: chat.id, running: false });
}

// ----- terminal -----
const terms = new Map();
const PROMPT = '\x1b[32msam@myai\x1b[0m:\x1b[34m~\x1b[0m$ ';
function out(t, data) { t.buffer += data; t.pos += data.length; emit({ type: 'term', id: t.id, data, pos: t.pos }); }
const COMMANDS = {
  help: () => 'This is a pretend shell. Try: ls, date, uptime, sensors, nvidia-smi, claude, clear, exit',
  ls: () => '\x1b[34mDocuments\x1b[0m  \x1b[34mDownloads\x1b[0m  \x1b[34mPictures\x1b[0m  \x1b[34mmyai-workspace\x1b[0m',
  pwd: () => HOME, whoami: () => 'sam', date: () => String(new Date()),
  uptime: () => ' up 3 days,  4:12,  1 user,  load average: 0.08, 0.12, 0.09',
  sensors: () => `k10temp\r\nTctl:  +${hw.temps.cpu} C`, 'nvidia-smi': () => 'NVIDIA GeForce RTX 5060 Ti   38C   Fan 0%   412MiB / 16311MiB',
  claude: () => 'On your PC, Claude Code would open here.',
};
function type(t, data) {
  for (const c of data) {
    if (c === '\r') {
      const line = t.line.trim(); t.line = '';
      if (line === 'exit') { terms.delete(t.id); emit({ type: 'term-exit', id: t.id }); return; }
      if (line === 'clear') { out(t, `\x1b[2J\x1b[H${PROMPT}`); continue; }
      const run = COMMANDS[line.split(' ')[0]];
      out(t, `\r\n${line ? `${run ? run() : `${line.split(' ')[0]}: not in this demo. Try: help`}\r\n` : ''}${PROMPT}`);
    } else if (c === '\x7f') { if (t.line) { t.line = t.line.slice(0, -1); out(t, '\b \b'); } } else if (c === '\x03') { t.line = ''; out(t, `^C\r\n${PROMPT}`); } else if (c >= ' ') { t.line += c; out(t, c); }
  }
}
function newTerm() { const t = { id: uid(), title: `Terminal ${terms.size + 1}`, buffer: `Pretend shell for the demo. Type "help".\r\n${PROMPT}`, pos: 1, line: '' }; terms.set(t.id, t); return t; }

// ----- fans and lights -----
const hw = { fan: 'auto', night_now: false, night: { on: true, from: '23:00', to: '08:00' }, lights: true, lights_busy: false, light_devices: ['Motherboard', 'Memory', 'GeForce RTX 5060 Ti'], light_error: null, gpu_fan: 0, note: null, temps: { cpu: 41, gpu: 38, disk: 36 },
  fans: [{ id: 'f1', label: 'Processor fan', rpm: 940, skip: false, pump: false }, { id: 'f2', label: 'Front case fan', rpm: 720, skip: false, pump: false }, { id: 'f3', label: 'Rear case fan', rpm: 760, skip: false, pump: false }] };
const RPM = { 'force-on': 2100, on: 1250, auto: 800, off: 0, 'force-off': 0 };
const TEMP = { 'force-on': 33, on: 37, auto: 41, off: 56, 'force-off': 58 };
globalThis.myaiDemoLights = () => hw.lights;
function setHardware(b) {
  if (b.fan) hw.fan = b.fan;
  if ('lights' in b) hw.lights = b.lights;
  if (b.night) hw.night = b.night;
  if (b.skip) for (const f of hw.fans) f.skip = b.skip.includes(f.id);
  hw.gpu_fan = { 'force-on': 100, on: 60 }[hw.fan] ?? 0;
  hw.temps.cpu = TEMP[hw.fan];
  hw.fans.forEach((f, i) => { const r = RPM[f.skip ? 'auto' : hw.fan]; f.rpm = r && r + i * 37; });
}

// ----- the pretend server -----
async function answer(method, path, search, body, raw) {
  const p = path.split('/').slice(2);
  if (p[0] === 'login') { signedIn = true; try { sessionStorage.removeItem('out'); } catch { /* fine */ } return {}; }
  if (p[0] === 'logout') { try { sessionStorage.setItem('out', '1'); } catch { /* fine */ } return {}; }
  if (!signedIn) throw Object.assign(new Error('Please sign in.'), { status: 401 });
  if (p[0] === 'me') return { role: 'user', home: HOME, workspace: WORK, host: 'myai' };
  if (p[0] === 'claude') return { models: [], commands: [{ name: 'compact', text: 'Summarize the chat to free up room' }, { name: 'init', text: 'Write a CLAUDE.md for this project' }, { name: 'code-review', text: 'Look for bugs in the current changes' }, { name: 'usage', text: 'Show plan usage' }], limits: [{ name: '5 hours', percent: 12 }, { name: 'This week', percent: 31 }] };
  if (p[0] === 'projects') {
    if (method === 'POST') { const path = `${WORK}/${body.name || body.url.split('/').at(-1).replace('.git', '')}`; dirs.add(path); return { path }; }
    return children(WORK).filter((d) => dirs.has(d) && !d.endsWith('/uploads')).map((path) => ({ path, name: path.split('/').at(-1), git: true }));
  }
  if (p[0] === 'find') { const at = search.get('cwd'), w = search.get('q').toLowerCase(); return [...fs.keys()].filter((f) => f.startsWith(`${at}/`) && f.slice(at.length).toLowerCase().includes(w)).map((f) => f.slice(at.length + 1)); }
  if (p[0] === 'sites') return method === 'POST' ? { url: './reading-list.html' } : [{ port: 5173, name: 'node', cwd: LIST }];
  if (p[0] === 'changes') {
    if (p[1]) { if (p[1] === 'undo') changed = changed.filter((f) => f.path !== body.path); if (p[1] === 'commit') changed = []; return {}; }
    return { repo: true, branch: 'main', files: search.get('cwd') === LIST ? changed : [] };
  }
  if (p[0] === 'search') { const w = search.get('q').toLowerCase(); return chats.filter((c) => JSON.stringify([c.title, c.events.map((e) => e.text)]).toLowerCase().includes(w)).map((c) => c.id); }
  if (p[0] === 'chats') {
    if (!p[1]) {
      if (method === 'GET') return chats.map(view);
      const c = { id: uid(), title: body.title || 'New chat', kind: body.kind, online: false, mode: 'default', model: '', cwd: body.cwd || WORK, effort: '', context: null, background: [], pinned: false, running: false, partial: '', updated: Date.now(), events: [] };
      if (body.mode) c.mode = body.mode;
      chats.push(c); emit({ type: 'chats' }); return view(c);
    }
    const c = chatOf(p[1]);
    if (p[2] === 'send') {
      if (c.title === 'New chat' && body.text) { c.title = body.text.slice(0, 60); emit({ type: 'chats' }); }
      log(c, 'user', { text: body.text, files: body.files, uuid: uid() });
      if (!c.running) pretend(c, body.text);
      return {};
    }
    if (p[2] === 'rewind') { const e = c.events.find((x) => x.seq === body.seq); c.events = c.events.filter((x) => x.seq < body.seq); return { text: e.text, files: e.files ?? [] }; }
    if (p[2] === 'resolve') { log(c, 'resolve', { id: body.id, decision: body.answers ? 'answered' : body.decision, answers: body.answers, message: body.message }); waiting.get(body.id)?.(body); return {}; }
    if (p[2] === 'stop') { c.stopped = true; for (const e of c.events) if (waiting.has(e.id) && !c.events.some((x) => x.t === 'resolve' && x.id === e.id)) { log(c, 'resolve', { id: e.id, decision: 'cancelled' }); waiting.get(e.id)({}); } log(c, 'stopped', {}); return {}; }
    if (method === 'PATCH') { Object.assign(c, body); emit({ type: 'chats' }); return view(c); }
    if (method === 'DELETE') { chats.splice(chats.indexOf(c), 1); emit({ type: 'chats' }); return {}; }
    const done = new Set(c.events.filter((e) => e.t === 'resolve').map((e) => e.id));
    return { ...c, events: [...c.events], open: c.events.filter((e) => (e.t === 'ask' || e.t === 'perm') && !done.has(e.id)).map((e) => e.id) };
  }
  if (p[0] === 'files') {
    const at = abs(search.get('path') ?? body?.path);
    if (!p[1]) {
      if (!dirs.has(at)) missing();
      return { path: at, parent: at === '/' ? null : parent(at), home: HOME, entries: children(at).map((f) => ({ name: f.split('/').at(-1), dir: dirs.has(f), size: fs.get(f)?.length ?? 2_400_000, mtime: now - 90 * MIN })).sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name)) };
    }
    if (p[1] === 'read') { if (!fs.has(at)) missing(); const text = fs.get(at); return text === null ? { path: at, kind: 'image', size: 2_400_000 } : { path: at, kind: 'text', text, mtime: 1, size: text.length, html: at.endsWith('.html') }; }
    if (p[1] === 'check') return Object.fromEntries(body.names.map((n) => [n, /^[~/]/.test(n) ? abs(n) : `${body.cwd}/${n}`]).filter(([, f]) => fs.has(f) || dirs.has(f)).map(([n, f]) => [n, { path: f, kind: kind(f) }]));
    if (p[1] === 'write') { fs.set(at, body.text); return { path: at, mtime: 1 }; }
    if (p[1] === 'mkdir') { dirs.add(at); return { path: at }; }
    if (p[1] === 'upload') { const to = `${abs(search.get('dir') || `${WORK}/uploads`)}/${search.get('name')}`; fs.set(to, raw.type.startsWith('image/') ? null : await raw.slice(0, 50_000).text()); return { path: to }; }
    const from = abs(body.from ?? body.path), hit = (x) => x === from || x.startsWith(`${from}/`);
    for (const f of [...fs.keys()].filter(hit)) { if (p[1] === 'move') fs.set(abs(body.to) + f.slice(from.length), fs.get(f)); fs.delete(f); }
    for (const d of [...dirs].filter(hit)) { if (p[1] === 'move') dirs.add(abs(body.to) + d.slice(from.length)); dirs.delete(d); }
    return {};
  }
  if (p[0] === 'terminals') {
    if (!p[1]) return method === 'POST' ? newTerm() : [...terms.values()];
    const t = terms.get(p[1]) ?? missing();
    if (p[2] === 'input') type(t, body.data);
    if (method === 'DELETE') { terms.delete(t.id); emit({ type: 'term-exit', id: t.id }); }
    return { buffer: t.buffer, pos: t.pos };
  }
  if (p[0] === 'screen') return { ready: true };
  if (p[0] === 'hardware') { if (method === 'POST') setHardware(body); return structuredClone(hw); }
  if (p[0] === 'update') return { version: 'demo', changes: [] };
  if (p[0] === 'system') return { host: 'myai', cpu: { name: 'AMD Ryzen 5 5500', cores: 12, use: 3 + Math.round(Math.random() * 6) }, memory: { used: 5.2e9, total: 32 * 2 ** 30 }, disk: { used: 214e9, total: 931e9 }, uptime: 274_320, gpu: { name: 'NVIDIA GeForce RTX 5060 Ti', use: 1, used: 412 * 2 ** 20, total: 16311 * 2 ** 20, temp: 38 } };
  return missing();
}
// Chats made in the demo are gone after a reload, so always begin with this one.
localStorage.setItem('chat', 'c1');
try { signedIn = !sessionStorage.getItem('out'); } catch { /* fine */ }

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, { method = 'GET', body } = {}) => {
  if (typeof input !== 'string' || !input.startsWith('/api/')) return realFetch(input, { method, body });
  const url = new URL(input, 'http://x');
  await wait(40);
  try {
    const raw = body instanceof Blob ? body : null;
    return Response.json(await answer(method, url.pathname, url.searchParams, raw || !body ? undefined : JSON.parse(body), raw));
  } catch (err) { return Response.json({ error: err.message }, { status: err.status ?? 500 }); }
};
globalThis.EventSource = class {
  static CLOSED = 2;
  constructor() { listeners.add(this); setTimeout(() => this.onopen?.(), 30); }
  close() { listeners.delete(this); }
};
const PHOTO = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><path fill="#9ad3ea" d="M0 0h640v230H0z"/><circle cx="500" cy="80" r="38" fill="#ffe08a"/><path fill="#3a8fb0" d="M0 200h640v90H0z"/><path fill="#ecd6a0" d="M0 290q180-50 340-15t300-5v130H0z"/></svg>')}`;
globalThis.myaiFileUrl = (kind, path) => {
  if (kind.startsWith('download?inline')) return PHOTO;
  if (kind.startsWith('preview') && fs.get(abs(path)) === PAGE) return './reading-list.html';
  if (kind.startsWith('preview')) return URL.createObjectURL(new Blob([fs.get(abs(path)) ?? ''], { type: 'text/html' }));
  return '#';
};
document.addEventListener('click', (e) => { if (e.target.closest?.('a[download]')) e.preventDefault(); }, true);
