import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
import { Terminal } from '/vendor/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit.mjs';
import { compare, count, createPanel, drawLines } from '/panel.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};
const q = encodeURIComponent;
// The demo swaps this out, because it has no server behind it.
const fileUrl = globalThis.myaiFileUrl ?? ((kind, path) => `/api/files/${kind}path=${q(path)}`);

// What a new chat starts with. Remembered from last time.
let setup = { cwd: '', mode: 'auto', model: '', effort: '' };
try { setup = { ...setup, ...JSON.parse(localStorage.getItem('setup')) }; } catch { /* start fresh */ }
const remember = (next) => { Object.assign(setup, next); localStorage.setItem('setup', JSON.stringify(setup)); };
const cwd = () => chat?.cwd || setup.cwd || me.workspace;
let panel, offers = { models: [], commands: [] }, projects = [];

let me, chats = [], chat = null, tab = 'chat', attached = [], source;

// ---------- helpers ----------

async function api(path, { method = 'GET', body, raw } = {}) {
  let res;
  try {
    res = await fetch(path, { method, ...(raw ? { body: raw } : body !== undefined && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) });
  } catch {
    throw new Error('Can\'t reach the PC right now.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') showLogin();
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
  return data;
}
const post = (path, body = {}) => api(path, { method: 'POST', body });

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}
const on = (id, event, fn) => $(id).addEventListener(event, async (e) => {
  try { await fn(e); } catch (err) { toast(err.message); }
});

// One dialog for prompts, confirmations and picking from a list.
function ask({ title, text = '', value, ok = 'OK', danger, choices, secret }) {
  const d = $('dialog'), input = d.querySelector('input'), okButton = d.querySelector('[value=ok]');
  d.querySelector('h2').textContent = title;
  d.querySelector('p').textContent = text;
  d.querySelector('p').hidden = !text;
  input.hidden = value === undefined;
  input.type = secret ? 'password' : 'text';
  input.autocomplete = 'off';
  input.value = value ?? '';
  okButton.textContent = ok;
  okButton.hidden = Boolean(choices);
  okButton.className = danger ? 'danger' : 'primary';
  d.querySelector('.choices').replaceChildren(...(choices ?? []).map((c) =>
    el('button', { value: c.value }, c.label, el('small', { textContent: c.hint }))));
  d.returnValue = '';
  d.showModal();
  if (value !== undefined) input.select();
  return new Promise((resolve) => {
    d.addEventListener('close', () => {
      const typed = secret ? input.value : input.value.trim();
      if (secret) input.value = '';
      if (!d.returnValue) resolve(null);
      else resolve(choices ? d.returnValue : value === undefined ? true : typed);
    }, { once: true });
  });
}
// Enter in the text box should mean OK, not Cancel (the first button).
$('dialog').querySelector('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('dialog').close('ok'); }
});

const bytes = (n, step = 1000) => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= step && i < 4) { n /= step; i += 1; }
  return `${i && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
};
const short = (path) => (path === me.home || path?.startsWith(`${me.home}/`) ? `~${path.slice(me.home.length)}` : path);

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') { node.target = '_blank'; node.rel = 'noopener noreferrer'; }
});
async function copy(button, text) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  } catch { toast('This browser blocked copying. Select the text instead.'); }
}
const copyButton = (text) => el('button', { type: 'button', className: 'copy', textContent: 'Copy', onclick: (e) => copy(e.target, text) });
function reply(text) {
  const body = markdown(text);
  body.querySelectorAll('pre').forEach((pre) => {
    const box = el('div', { className: 'code' });
    pre.replaceWith(box);
    box.append(pre, copyButton(pre.textContent));
  });
  const node = el('div', { className: 'reply' }, body, copyButton(text));
  if (me.role === 'user') connect(body, node);
  return node;
}

// ---------- files and sites mentioned in a chat ----------

// Asks the PC which of these names are real files, many at a time.
let asked = new Map(), asking;
function check(name) {
  const at = cwd(), key = `${at}\n${name}`;
  if (!asked.has(key)) {
    let done;
    asked.set(key, Object.assign(new Promise((r) => { done = r; }), { at, name, done: (v) => done(v) }));
    asking ??= setTimeout(async () => {
      const all = [...asked.values()];
      asked = new Map(); asking = undefined;
      for (const dir of new Set(all.map((x) => x.at))) {
        const mine = all.filter((x) => x.at === dir);
        for (let i = 0; i < mine.length; i += 200) {
          const part = mine.slice(i, i + 200);
          const found = await post('/api/files/check', { cwd: dir, names: part.map((x) => x.name) }).catch(() => ({}));
          for (const x of part) x.done(found[x.name]);
        }
      }
    }, 30);
  }
  return asked.get(key);
}
function openPath({ path, kind }, line) {
  if (kind === 'image') return look(path);
  if (kind === 'folder') return panel.openFiles(path);
  if (kind === 'html') return panel.openSite({ path });
  return panel.openFile(path, line);
}
const thumb = (path, big) => {
  const node = el('button', { type: 'button', className: `thumb${big ? ' big' : ''}`, title: short(path), ariaLabel: `Enlarge ${path.split('/').at(-1)}`, onclick: () => look(path) }, el('img', { src: fileUrl('download?inline&', path), alt: '', loading: 'lazy' }));
  node.dataset.look = path;
  // Pictures arrive after their message, so keep the newest text in view.
  node.firstChild.onload = () => { if (nearBottom(500)) toBottom(); };
  return node;
};
const LOCAL = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{4,5})(?:\/|$)/;
const NAME = /(?:~|\.{1,2})?(?:\/[\w.@+-]+)+\/?|[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)*\.[A-Za-z]\w{0,7}/g;
const fileLink = (hit, content, line) => el('button', { type: 'button', className: 'link', title: hit.path, onclick: () => openPath(hit, line) }, content);

// Turns file names and localhost addresses in a reply into things you can open.
// Files are often named before Claude has made them. Look again when it finishes.
let missing = [];
function lookAgain() { const list = missing; missing = []; for (const retry of list) retry(); }
function connect(body, reply) {
  const pictures = new Set();
  const found = async (name, use) => {
    const [, bare, line] = /^(.*?)(?::(\d+)(?:[:-]\d+)?)?$/.exec(name), hit = await check(bare);
    if (!hit) { if (chat?.running && missing.length < 500) missing.push(() => { if (body.isConnected) found(name, use); }); return; }
    use(hit, line && Number(line));
    if (hit.kind === 'image' && !pictures.has(hit.path) && pictures.size < 12) {
      if (!pictures.size) reply.insertBefore(el('div', { className: 'gallery' }), reply.lastChild);
      pictures.add(hit.path);
      reply.querySelector('.gallery').append(thumb(hit.path));
    }
  };
  body.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') ?? '';
    if (/^(https?|data):/.test(src)) return;
    img.remove();
    found(decode(src), () => {});
  });
  body.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href'), port = LOCAL.exec(href)?.[1];
    if (port) a.onclick = (e) => { e.preventDefault(); panel.openSite({ port: Number(port) }); };
    else if (!/^[a-z][\w+.-]*:|^#/i.test(href)) { a.onclick = (e) => e.preventDefault(); found(decode(href), (hit, line) => { a.onclick = (e) => { e.preventDefault(); openPath(hit, line); }; }); }
  });
  body.querySelectorAll('code').forEach((code) => {
    if (code.closest('pre, a') || code.textContent.length > 300) return;
    const port = LOCAL.exec(code.textContent)?.[1];
    if (port) { const b = el('button', { type: 'button', className: 'link', onclick: () => panel.openSite({ port: Number(port) }) }); code.replaceWith(b); b.append(code); } else if (/[./]/.test(code.textContent) && /\w/.test(code.textContent)) found(code.textContent, (hit, line) => { const b = fileLink(hit, '', line); code.replaceWith(b); b.append(code); });
  });
  const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), texts = [];
  while (walk.nextNode()) if (!walk.currentNode.parentElement.closest('pre, code, a')) texts.push(walk.currentNode);
  for (const node of texts) {
    for (const m of [...node.data.matchAll(NAME)].slice(0, 40)) {
      const name = m[0].replace(/[.]+$/, '');
      found(name, (hit) => {
        // The text may have been split by an earlier link, so look for it again.
        const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        while (w.nextNode()) {
          const at = w.currentNode.data.indexOf(name);
          if (at < 0 || w.currentNode.parentElement.closest('pre, code, a, .link')) continue;
          const rest = w.currentNode.splitText(at);
          rest.splitText(name.length);
          rest.replaceWith(fileLink(hit, name));
          return;
        }
      });
    }
  }
}
const decode = (s) => { try { return decodeURI(s); } catch { return s; } };

// A photo, full size. Goes through all photos in the chat.
let looking;
function look(path) {
  looking = path;
  const all = looks(), i = all.indexOf(path);
  $('lightbox').querySelector('img').src = fileUrl('download?inline&', path);
  $('lightbox').querySelector('img').alt = path.split('/').at(-1);
  $('look-save').href = fileUrl('download?', path);
  $('look-back').hidden = $('look-next').hidden = i < 0 || all.length < 2;
  $('look-back').disabled = i <= 0;
  $('look-next').disabled = i === all.length - 1;
  if (!$('lightbox').open) $('lightbox').showModal();
}
const looks = () => [...new Set([...document.querySelectorAll('#log [data-look]')].map((n) => n.dataset.look))];
const step = (by) => { const all = looks(), next = all[all.indexOf(looking) + by]; if (next && all.includes(looking)) look(next); };
$('look-back').addEventListener('click', () => step(-1));
$('look-next').addEventListener('click', () => step(1));
$('look-close').addEventListener('click', () => $('lightbox').close());
$('lightbox').addEventListener('click', (e) => { if (e.target === $('lightbox')) $('lightbox').close(); });
$('lightbox').addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); });
const markdown = (text) => el('div', {
  className: 'md',
  innerHTML: DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }).replace(/<input (checked="" )?[^>]*type="checkbox"[^>]*>/g, (_, on) => (on ? '☑ ' : '☐ ')), { FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style', 'class', 'id'] }),
});

// ---------- sign in ----------

function showLogin() {
  source?.close();
  $('app').hidden = true;
  $('login').hidden = false;
  $('password').focus();
}
$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await post('/api/login', { password: $('password').value });
    $('password').value = '';
    // A fresh page, so nothing from another sign-in stays in memory.
    location.reload();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('password').select();
  }
});
on('logout', 'click', async () => { await post('/api/logout'); location.reload(); });

async function start() {
  me = await api('/api/me');
  $('login').hidden = true;
  $('app').hidden = false;
  $('who').textContent = me.role === 'agent' ? 'Signed in as Claude' : me.host;
  document.querySelectorAll('[data-user]').forEach((n) => { n.hidden = me.role === 'agent'; });
  if (me.role === 'user') await Promise.all([loadOffers(), loadProjects()]).catch((err) => toast(err.message));
  await loadChats();
  openTab('chat');
  const last = localStorage.getItem('chat');
  if (chats.some((c) => c.id === last)) await openChat(last); else renderChat();
  listen();
}

// ---------- live updates ----------

function listen() {
  source = new EventSource('/api/events');
  let opened = false;
  source.onopen = async () => {
    $('offline').hidden = true;
    // After a gap, fetch what we missed.
    if (opened) {
      try {
        await loadChats();
        if (chat) await openChat(chat.id, true);
        if (tab === 'terminal') await loadTerminals();
      } catch { /* the next reconnect tries again */ }
    }
    opened = true;
  };
  source.onerror = () => {
    $('offline').hidden = false;
    // The browser gives up after an error reply such as 401, so check by hand.
    if (source.readyState === EventSource.CLOSED) setTimeout(() => api('/api/me').then(listen, () => { if ($('login').hidden) source.onerror(); }), 3000);
  };
  source.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === 'term') return termOutput(m);
    if (m.type === 'term-exit') return termExit(m.id);
    if (m.type === 'chats') return void loadChats().catch(() => {});
    if (m.type === 'offers') return void (me.role === 'user' && loadOffers().catch(() => {}));
    const item = chats.find((c) => c.id === m.chat);
    if (item && m.type === 'state') item.running = m.running;
    if (item && m.type === 'online') item.online = m.online;
    if (item && m.type === 'event') item.updated = m.event.at;
    if (item) notify(item, m);
    if (m.type !== 'delta') renderList();
    if (!chat || m.chat !== chat.id) return;
    if (m.type === 'reload') return void openChat(m.chat, true).catch(() => {});
    if (m.type === 'waiting') { chat.waiting = m.waiting; drawWaiting(); }
    if (m.type === 'context') { chat.context = m.percent; renderBar(); }
    if (m.type === 'background') { chat.background = m.tasks; renderBar(); }
    if (m.type === 'event') addEvent(m.event);
    if (m.type === 'delta') { chat.partial += m.text; drawPartial(); drawWorking(); }
    if (m.type === 'state') { chat.running = m.running; if (!m.running) { chat.partial = ''; drawPartial(); panel.refresh(); lookAgain(); } renderBar(); drawTodo(); }
    if (m.type === 'online') { chat.online = m.online; renderBar(); }
  };
}

// ---------- tabs ----------

function openTab(name) {
  tab = name;
  if (name !== 'screen') disconnectScreen();
  for (const s of ['chat', 'files', 'terminal', 'screen', 'system']) $(`tab-${s}`).hidden = s !== name;
  document.querySelectorAll('#tabs button').forEach((b) => b.toggleAttribute('aria-current', b.dataset.tab === name));
  $('side').classList.remove('open');
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', async () => {
  openTab(b.dataset.tab);
  try {
    if (tab === 'files' && !folder) await openFolder(localStorage.getItem('folder') || me.workspace).catch(() => openFolder(me.home));
    if (tab === 'terminal') await loadTerminals();
    if (tab === 'screen') await connectScreen();
    if (tab === 'system') await Promise.all([loadSystem(), loadHardware(), drawUpdate()]);
  } catch (err) { toast(err.message); }
}));
document.querySelectorAll('.menu').forEach((b) => b.addEventListener('click', () => $('side').classList.add('open')));
$('close-side').addEventListener('click', () => $('side').classList.remove('open'));
document.querySelector('main').addEventListener('click', (e) => { if (!e.target.closest('.menu')) $('side').classList.remove('open'); });

// ---------- chats ----------

async function loadChats() {
  chats = await api('/api/chats');
  if (chat) {
    const fresh = chats.find((c) => c.id === chat.id);
    if (fresh) { const { events, open, partial } = chat; chat = { ...fresh, events, open, partial }; renderBar(); }
    else { chat = null; renderChat(); }
  }
  renderList();
}

function renderList() {
  chats.sort((a, b) => b.pinned - a.pinned || b.updated - a.updated);
  const shown = found ? chats.filter((c) => found.has(c.id)) : chats;
  if (!shown.length && found) return $('chats').replaceChildren(el('li', { className: 'note', textContent: 'No chats match.' }));
  $('chats').replaceChildren(...shown.map((c) => {
    const tag = c.kind === 'bridge' ? (c.online ? 'connected' : 'away') : c.running ? 'working' : c.pinned ? 'pinned' : '';
    const button = el('button', { onclick: () => { openTab('chat'); openChat(c.id).catch((err) => toast(err.message)); } },
      el('span', { className: 'name', textContent: c.title }), tag === 'working' ? el('span', { className: 'spin', role: 'img', ariaLabel: 'Claude is working' }) : tag && el('span', { className: 'tag', textContent: tag }));
    if (c.id === chat?.id) button.setAttribute('aria-current', 'true');
    return el('li', {}, button, me.role === 'user' && el('button', { className: 'icon rename', textContent: '✎', title: 'Rename', ariaLabel: `Rename ${c.title}`, onclick: () => rename(c).catch((err) => toast(err.message)) }));
  }));
}

let found = null, searching;
$('search').addEventListener('input', () => {
  clearTimeout(searching);
  searching = setTimeout(async () => {
    const text = $('search').value.trim();
    try {
      const ids = text ? new Set(await api(`/api/search?q=${q(text)}`)) : null;
      if ($('search').value.trim() === text) { found = ids; renderList(); }
    } catch (err) { toast(err.message); }
  }, 200);
});

let opening = 0;
async function openChat(id, keepScroll) {
  const ticket = opening += 1;
  const next = await api(`/api/chats/${id}`);
  if (ticket !== opening) return;
  const switching = chat?.id !== id;
  chat = { ...next, partial: next.partial ?? '' };
  if (switching) { panel.reset(); attached = []; renderAttached(); $('text').value = localStorage.getItem(`draft:${id}`) ?? ''; grow(); }
  localStorage.setItem('chat', id);
  renderChat(keepScroll);
  renderList();
}

// On phones, Enter makes a new line, as people expect there.
const KEYBOARD = matchMedia('(pointer: fine)').matches, MAC = /Mac/.test(navigator.platform);
function renderBar() {
  const agent = me.role === 'agent';
  $('chat-title').textContent = chat?.title ?? '';
  $('chat-title').disabled = agent;
  $('chat-delete').hidden = $('chat-pin').hidden = !chat || agent;
  $('chat-pin').textContent = chat?.pinned ? 'Unpin' : 'Pin';
  // With no chat open, sending a message starts one.
  $('composer').hidden = !chat && agent;
  const bridge = chat?.kind === 'bridge', now = chat ?? setup;
  $('local-options').hidden = bridge || agent;
  $('mode').value = now.mode;
  $('mode').classList.toggle('full', now.mode === 'bypassPermissions');
  if (![...$('model').options].some((o) => o.value === now.model)) $('model').append(el('option', { value: now.model, textContent: now.model }));
  $('model').value = now.model;
  $('effort').value = now.effort;
  $('folder').textContent = cwd() === me.workspace ? 'No project' : cwd() === me.home ? '~' : cwd().split('/').at(-1) || '/';
  $('folder').title = `Claude works in ${cwd()}`;
  $('panel-open').hidden = agent || bridge || !chat;
  $('chat-context').hidden = chat?.context == null;
  $('chat-context').textContent = `${chat?.context}% full`;
  drawWorking();
  $('chat-tasks').hidden = !chat?.background?.length;
  $('chat-tasks').textContent = `${chat?.background?.length} in background`;
  if (!chat) {
    $('chat-status').textContent = '';
    $('stop').hidden = $('queue').hidden = true;
    $('send').textContent = 'Send';
    $('text').placeholder = 'Message Claude';
    return;
  }
  $('chat-status').textContent = bridge ? (agent ? 'You are replying as Claude' : chat.online ? 'Claude is connected' : 'Claude is away') : '';
  const busy = !bridge && chat.running;
  $('stop').hidden = $('queue').hidden = !busy;
  $('send').textContent = 'Send';
  $('send').title = busy ? 'Claude reads it at the next pause, without stopping' : '';
  $('queue').title = 'Claude reads it after this reply';
  $('text').placeholder = agent ? 'Reply as Claude' : busy && KEYBOARD ? `Enter: at the next pause · ${MAC ? '⌘' : 'Ctrl+'}Enter: after this reply` : 'Message Claude';
}

const nearBottom = (room = 120) => $('log').scrollHeight - $('log').scrollTop - $('log').clientHeight < room;
const toBottom = () => { $('log').scrollTop = $('log').scrollHeight; };

function renderChat(keepScroll) {
  const top = $('log').scrollTop, stick = !keepScroll || nearBottom();
  $('log').replaceChildren();
  renderBar();
  drawTodo();
  if (!chat) {
    $('log').append(me.role === 'agent'
      ? el('div', { className: 'empty' }, el('h2', { textContent: 'Choose a chat to reply in' }), el('p', { textContent: 'Only connected chats are listed for this sign-in.' }))
      : startPage());
    return;
  }
  if (!chat.events.length) {
    $('log').append(el('div', { className: 'empty' }, el('h2', { textContent: chat.kind === 'bridge' ? 'Waiting for messages' : 'Ready' }),
      el('p', { textContent: chat.kind === 'bridge' ? `Tell a Claude that has the MyAI connection to join the chat named “${chat.title}”.` : `Claude will work in ${short(chat.cwd)}.` })));
  }
  for (const e of chat.events) drawEvent(e);
  drawWorking();
  drawPartial();
  if (stick) toBottom(); else $('log').scrollTop = top;
}

function addEvent(e) {
  if (e.seq <= (chat.events.at(-1)?.seq ?? 0)) return;
  const stick = nearBottom() || (e.t === 'user' && me.role === 'user');
  if (!chat.events.length) $('log').replaceChildren();
  chat.events.push(e);
  if (e.t === 'text') chat.partial = '';
  if (e.t === 'ask' || e.t === 'perm') chat.open.push(e.id);
  if (e.t === 'resolve') chat.open = chat.open.filter((id) => id !== e.id);
  $('partial')?.remove();
  drawEvent(e);
  drawPartial();
  skew = Date.now() - e.at;
  drawWorking();
  if (['tool', 'result', 'user'].includes(e.t)) drawTodo();
  // On a wide screen there is room to open the site right away.
  if (e.t === 'site' && me.role === 'user' && tab === 'chat' && matchMedia('(min-width: 1000px)').matches) panel.openSite(e.port ? { port: e.port } : { path: e.path });
  if (stick) toBottom();
}

// ---------- to-do list ----------

function todos() {
  let list = [];
  for (const e of chat?.events ?? []) {
    if (e.t !== 'tool' || e.sub) continue;
    if (e.name === 'TodoWrite') list = (e.input.todos ?? []).map((x) => ({ text: x.content, status: x.status }));
    if (e.name === 'TaskCreate') {
      const said = chat.events.find((r) => r.t === 'result' && r.id === e.id)?.text;
      if (list.length && list.every((x) => x.status === 'completed')) list = [];
      list.push({ id: /#(\d+)/.exec(said)?.[1] ?? String(list.length + 1), text: e.input.subject, status: 'pending' });
    }
    if (e.name === 'TaskUpdate') {
      const item = list.find((x) => x.id === String(e.input.taskId));
      if (item && e.input.status === 'deleted') list = list.filter((x) => x !== item);
      else if (item) { item.status = e.input.status ?? item.status; item.text = e.input.subject ?? item.text; }
    }
  }
  return list;
}
// The line above the message box: what Claude is doing right now, and for how long.
let skew = 0;
const HIDDEN = /^(TodoWrite|Task(Create|Update|List|Get)|ToolSearch)$/;
function doing({ name, input }) {
  const what = summary(input);
  if (name === 'Bash') return `Running: ${input.description || what}`;
  if (name === 'Read') return `Reading ${what}`;
  if (/Edit|Write/.test(name)) return `Editing ${what}`;
  if (/^(Grep|Glob)$/.test(name)) return `Searching for ${what}`;
  if (/^Web/.test(name)) return `Looking on the web: ${what}`;
  if (/^(Agent|Task)$/.test(name)) return `A helper is working: ${input.description || what}`;
  if (name.endsWith('run_as_admin')) return `Running as administrator: ${input.reason || what}`;
  return `Using ${toolName(name)}`;
}
// Steps that have started and not finished, in this turn only.
function unfinished() {
  const from = chat.events.findLastIndex((e) => e.t === 'stopped' || e.t === 'error' || (e.t === 'user' && e.after !== undefined));
  const now = chat.events.slice(from + 1), done = new Set(now.filter((e) => e.t === 'result').map((e) => e.id));
  return now.filter((e) => e.t === 'tool' && !done.has(e.id));
}
function drawWorking() {
  const on = Boolean(chat?.running) && chat.kind !== 'bridge', steps = on ? unfinished() : [], ids = new Set(steps.map((e) => e.id));
  $('working').hidden = !on;
  document.querySelectorAll('#log .tool').forEach((row) => row.classList.toggle('running', ids.has(row.dataset.tool) && !chat.open.length));
  if (!on) return;
  const seen = steps.filter((e) => !HIDDEN.test(e.name)), last = chat.events.at(-1), asks = chat.open.length > 0;
  const text = last?.t === 'stopped' ? 'Stopping…' : asks ? 'Waiting for your answer' : seen.length ? `${doing(seen.at(-1))}${seen.length > 1 ? ` (and ${seen.length - 1} more)` : ''}` : chat.partial ? 'Writing…' : 'Thinking…';
  const label = $('working').querySelector('.grow');
  if (label.textContent !== text) label.textContent = text;
  $('working').classList.toggle('asks', asks);
  const seconds = Math.max(0, Math.floor((Date.now() - skew - ((asks ? last : seen.at(-1) ?? last)?.at ?? Date.now())) / 1000));
  $('working').querySelector('.time').textContent = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
setInterval(() => { if (chat?.running && tab === 'chat') drawWorking(); }, 1000);

function drawTodo() {
  const list = todos(), done = list.filter((x) => x.status === 'completed').length;
  // Once everything is finished and Claude rests, it only takes up space.
  $('todo').hidden = !list.length || (done === list.length && !chat.running);
  const now = list.find((x) => x.status === 'in_progress');
  $('todo').querySelector('summary').textContent = `${done} of ${list.length} done${now ? `. Now: ${now.text}` : ''}`;
  $('todo').querySelector('ul').replaceChildren(...list.map((x) => el('li', { className: x.status, textContent: x.text })));
}

// ---------- starting something new ----------

async function loadOffers() {
  offers = await api('/api/claude');
  if (offers.models.length) { $('model').replaceChildren(...offers.models.map((m) => el('option', { value: m.value, textContent: m.value ? m.name : 'Model: default' }))); renderBar(); }
}
async function loadProjects() { projects = await api('/api/projects'); }

function choose(path) {
  remember({ cwd: path === me.workspace ? '' : path });
  renderChat();
  $('text').focus();
}
function startPage() {
  const card = (path, name, hint) => {
    const b = el('button', { type: 'button', onclick: () => choose(path) }, el('strong', { textContent: name }), el('small', { textContent: hint }));
    b.setAttribute('aria-pressed', path === cwd());
    return b;
  };
  const act = (fn) => async () => { try { await fn(); } catch (err) { toast(err.message); } };
  const button = (textContent, fn) => el('button', { type: 'button', textContent, onclick: act(fn) });
  const list = projects.slice(0, 11);
  if (setup.cwd && !list.some((p) => p.path === setup.cwd)) list.unshift({ path: setup.cwd, name: setup.cwd.split('/').at(-1) || '/' });
  return el('div', { className: 'start' }, el('h2', { textContent: 'What should Claude work on?' }), el('h3', { textContent: 'Project' }),
    el('div', { className: 'projects' }, card(me.workspace, 'No project', 'Just ask something'), ...list.map((p) => card(p.path, p.name, short(p.path)))),
    el('div', { className: 'row' },
      button('New project', async () => {
        const name = await ask({ title: 'New project', text: 'Starts from an empty folder, with changes tracked from the beginning.', value: '', ok: 'Create' });
        if (!name) return;
        const { path } = await post('/api/projects', { name });
        await loadProjects();
        choose(path);
      }),
      button('Open a folder', async () => { const path = await pickFolder(setup.cwd || me.home); if (path) choose(path); }),
      button('Copy from Git', async () => {
        const url = await ask({ title: 'Copy a project from Git', text: 'Paste its address, for example from GitHub.', value: '', ok: 'Copy' });
        if (!url) return;
        toast('Copying the project…');
        const { path } = await post('/api/projects', { url });
        await loadProjects();
        choose(path);
      })),
    el('button', { type: 'button', className: 'link', textContent: 'Connect a Claude that runs somewhere else', onclick: act(connectClaude) }));
}

function pickFolder(from) {
  let at;
  const draw = async (path) => {
    const list = await api(`/api/files?path=${q(path)}`);
    at = list.path;
    $('pick-path').textContent = short(at);
    $('pick-up').disabled = !list.parent;
    $('pick-up').onclick = () => draw(list.parent).catch((err) => toast(err.message));
    const inside = list.entries.filter((e) => e.dir && !e.name.startsWith('.'));
    $('pick-list').replaceChildren(...inside.map((e) => el('button', { type: 'button', className: 'dir', textContent: `${e.name}/`, onclick: () => draw(`${at === '/' ? '' : at}/${e.name}`).catch((err) => toast(err.message)) })), !inside.length && el('p', { className: 'note', textContent: 'No folders in here.' }) || '');
  };
  return new Promise((resolve, reject) => {
    const end = (value) => { $('picker').onclose = null; $('picker').close(); resolve(value); };
    $('pick-ok').onclick = () => end(at);
    $('pick-cancel').onclick = () => end(null);
    $('picker').onclose = () => resolve(null);
    draw(from).catch(() => draw(me.home)).then(() => $('picker').showModal(), reject);
  });
}

let drawing = false;
function drawPartial() {
  if (drawing) return;
  drawing = true;
  requestAnimationFrame(() => {
    drawing = false;
    const stick = nearBottom();
    $('partial')?.remove();
    if (!chat?.partial) return;
    const node = markdown(chat.partial);
    node.id = 'partial';
    $('log').append(node);
    if (stick) toBottom();
  });
}

const toolName = (name) => ({ mcp__myai__see_screen: 'Look at the screen', mcp__myai__run_as_admin: 'Administrator' }[name] ?? name.replace(/^mcp__(.+?)__/, '$1: '));
function summary(input = {}) {
  if (input.command && input.description) return input.description;
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? '';
  const line = String(v).split('\n')[0];
  return line.startsWith(`${cwd()}/`) ? line.slice(cwd().length + 1) : short(line);
}
const details = (input) => (typeof input?.command === 'string' ? input.command : JSON.stringify(input, null, 2));

// Under each of your messages: Edit, or Cancel while it waits for its turn.
function userRow(e) {
  const row = el('div', { className: 'user-row' });
  row.fill = () => {
    const waits = Boolean(chat?.waiting?.includes(e.uuid));
    if (row.waits === waits) return;
    row.waits = waits;
    row.replaceChildren(...(waits
      ? [el('span', { className: 'note', textContent: e.now ? 'Claude reads this at the next pause' : 'Waiting for this reply to end' }), el('button', { type: 'button', textContent: 'Cancel', onclick: () => unsend(e).catch((err) => toast(err.message)) })]
      : [el('button', { type: 'button', textContent: 'Edit', title: 'Go back to this message', onclick: () => goBack(e).catch((err) => toast(err.message)) })]));
  };
  row.fill();
  return row;
}
const drawWaiting = () => document.querySelectorAll('#log .user-row').forEach((row) => row.fill?.());
async function unsend(e) {
  const { text, files } = await post(`/api/chats/${chat.id}/unsend`, { uuid: e.uuid });
  // Back in the box to change it, unless something else is being written.
  if ($('text').value.trim() || attached.length) return;
  attached = files;
  renderAttached();
  write(text);
}

function drawEvent(e) {
  const log = $('log');
  if (e.t === 'user') {
    const node = el('div', { className: 'user' }, e.text);
    log.append(node);
    for (const f of e.files ?? []) {
      if (PICTURE.test(f) && me.role === 'user') { if (!node.querySelector('.gallery')) node.append(el('div', { className: 'gallery' })); node.querySelector('.gallery').append(thumb(f)); } else node.append(me.role === 'user' ? el('button', { type: 'button', className: 'link', textContent: short(f), onclick: async () => { const hit = await check(f); if (hit) openPath(hit); else toast('That file is gone.'); } }) : el('div', {}, short(f)));
    }
    if (e.uuid && me.role === 'user') { log.append(userRow(e)); }
  } else if (e.t === 'note') {
    log.append(el('p', { className: 'note', textContent: e.text }));
  } else if (e.t === 'show') {
    log.append(shown(e));
  } else if (e.t === 'site') {
    log.append(el('div', { className: 'card' }, el('span', { className: 'grow', textContent: e.port ? `Website on port ${e.port}` : `Page: ${e.path.split('/').at(-1)}` }), el('button', { type: 'button', className: 'primary', textContent: 'Open', onclick: () => panel.openSite(e.port ? { port: e.port } : { path: e.path }) })));
  } else if (e.t === 'text') {
    log.append(reply(e.text));
  } else if (e.t === 'thinking') {
    log.append(el('details', { className: 'thinking' }, el('summary', { textContent: 'Thinking' }), markdown(e.text)));
  } else if (e.t === 'tool') {
    if (HIDDEN.test(e.name)) return;
    log.append(toolRow(e));
  } else if (e.t === 'result') {
    const node = log.querySelector(`[data-tool="${CSS.escape(e.id)}"]`);
    const tool = chat.events.find((x) => x.t === 'tool' && x.id === e.id);
    const seen = [...(e.images ?? []), ...(tool?.name === 'Read' && PICTURE.test(tool.input.file_path) && !e.error ? [tool.input.file_path] : [])];
    if (node && seen.length && me.role === 'user') node.after(el('div', { className: 'gallery' }, ...seen.map((p) => thumb(p))));
    // The change itself is already shown, so "file updated" adds nothing.
    if (node && e.text && (e.error || !['Edit', 'Write', 'MultiEdit'].includes(tool?.name))) node.append(el('pre', { textContent: e.text }));
    if (node && e.error) node.classList.add('failed');
  } else if (e.t === 'perm' || e.t === 'ask') {
    const node = el('div', { className: 'request' });
    node.dataset.request = e.id;
    log.append(node);
    if (e.t === 'perm') drawPermission(node, e); else drawQuestions(node, e);
  } else if (e.t === 'resolve') {
    const node = log.querySelector(`[data-request="${CSS.escape(e.id)}"]`);
    if (node) drawResolved(node, chat.events.find((x) => x.id === e.id && x.t !== 'resolve'), e);
  } else if (e.t === 'error') {
    log.append(el('div', { className: 'error', textContent: e.text }));
    if (/log ?in|authenticat|api key|credential/i.test(e.text)) log.append(el('p', { className: 'note', textContent: 'Claude may need to sign in on this PC. Open the Terminal tab, run “claude”, and follow the steps. Then send your message again.' }));
  } else if (e.t === 'stopped') {
    log.append(el('p', { className: 'note', textContent: e.now ? 'You interrupted Claude.' : 'You stopped Claude.' }));
  }
}

const PICTURE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

function toolRow({ id, name, input }) {
  const file = ['Edit', 'Write', 'MultiEdit', 'Read', 'NotebookEdit'].includes(name) && (input.file_path ?? input.notebook_path);
  const lines = name === 'Write' ? compare('', input.content ?? '') : name === 'Edit' ? compare(input.old_string ?? '', input.new_string ?? '')
    : name === 'MultiEdit' ? (input.edits ?? []).flatMap((x) => [...compare(x.old_string, x.new_string), ['@', '']]) : null;
  const [plus, minus] = lines ? count(lines) : [];
  const node = el('details', { className: 'tool' }, el('summary', {}, `${toolName(name)} `, el('code', { textContent: summary(input) }),
    lines && el('span', { className: 'plus', textContent: `+${plus}` }), minus > 0 && el('span', { className: 'minus', textContent: `−${minus}` })));
  if (file && me.role === 'user') node.append(el('div', { className: 'row pad' }, el('button', { type: 'button', textContent: 'Open file', onclick: async () => { const hit = await check(file); if (hit) openPath(hit); else toast('That file is gone.'); } })));
  node.append(lines ? drawLines(el, lines) : el('pre', { textContent: details(input) }));
  node.dataset.tool = id;
  return node;
}

function shown({ path, kind }) {
  if (me.role !== 'user') return el('p', { className: 'note', textContent: path });
  const src = fileUrl('download?inline&', path);
  if (kind === 'image') return el('div', { className: 'shown' }, thumb(path, true));
  if (kind === 'video' || kind === 'audio') return el('div', { className: 'shown' }, el(kind, { src, controls: true, preload: 'metadata' }));
  return el('div', { className: 'card' }, el('span', { className: 'grow path', textContent: path.split('/').at(-1), title: path }), el('button', { type: 'button', className: 'primary', textContent: 'Open', onclick: () => openPath({ path, kind }) }));
}

// Editing an old message takes the chat back to that point.
async function goBack(e) {
  const how = await ask({ title: 'Edit this message?', text: `Everything after it leaves this chat.${chat.background?.length ? ' Background commands stop too.' : ''}`, choices: [
    { value: 'files', label: 'Also put files back', hint: 'Undoes what Claude edited since then. Changes made by commands stay.' },
    { value: 'chat', label: 'Keep files as they are', hint: 'Only the conversation goes back.' },
  ] });
  if (!how) return;
  const id = chat.id, { text, files } = await post(`/api/chats/${id}/rewind`, { seq: e.seq, files: how === 'files' });
  await openChat(id);
  attached = files;
  renderAttached();
  write(text);
}
// Puts text in the message box, after anything already there.
function write(text) {
  openTab('chat');
  if (!matchMedia('(min-width: 1000px)').matches) panel.close();
  $('text').value = [$('text').value.trim(), text].filter(Boolean).join('\n\n');
  $('text').dispatchEvent(new Event('input'));
  $('text').focus();
}

async function resolve(node, id, body) {
  node.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    await post(`/api/chats/${chat.id}/resolve`, { id, ...body });
  } catch (err) {
    toast(err.message);
    node.querySelectorAll('button').forEach((b) => { b.disabled = false; });
  }
}

const refuse = (node, e) => el('button', { type: 'button', textContent: 'Don\'t allow', onclick: async () => {
  const message = await ask({ title: 'Don\'t allow', text: 'You can tell Claude what to do instead.', value: '', ok: 'Don\'t allow' });
  if (message !== null) resolve(node, e.id, { decision: 'deny', message });
} });
function drawAdmin(node, e) {
  node.append(el('h3', { textContent: 'Claude wants to run this as administrator' }), el('p', { textContent: `Claude says: ${e.input.reason}` }), el('pre', { textContent: e.input.command }));
  if (me.role !== 'user') return;
  const password = el('input', { type: 'password', placeholder: 'This PC\'s password', ariaLabel: 'This PC\'s password', autocomplete: 'off', required: true });
  node.append(el('form', { className: 'row', onsubmit: async (ev) => {
    ev.preventDefault();
    const typed = password.value;
    password.value = '';
    await resolve(node, e.id, { decision: 'allow', password: typed });
  } }, password, el('button', { className: 'primary', textContent: 'Run' }), refuse(node, e)),
  el('p', { className: 'note', textContent: 'It can change anything on the PC, so only run it if you understand it. Your password is used once and not saved. Stop doesn\'t end a command that has started.' }));
}
function drawPermission(node, e) {
  const names = { Bash: 'Claude wants to run a command', Write: 'Claude wants to write a file', Edit: 'Claude wants to edit a file', WebFetch: 'Claude wants to open a web page', ExitPlanMode: 'Claude finished a plan' };
  if (e.tool === 'mcp__myai__run_as_admin') return drawAdmin(node, e);
  if (e.tool === 'mcp__myai__see_screen') node.append(el('h3', { textContent: 'Claude wants to see the PC\'s screen' }), el('p', { textContent: 'Everything visible on it goes to Claude, including open messages. You\'ll see the picture here too.' }));
  const plan = e.tool === 'ExitPlanMode' && e.input.plan;
  if (!e.tool.endsWith('see_screen')) node.append(el('h3', { textContent: names[e.tool] ?? `Claude wants to use ${e.tool}` }), plan ? markdown(plan) : el('pre', { textContent: details(e.input) }));
  if (me.role !== 'user') return;
  node.append(el('div', { className: 'row' },
    el('button', { className: 'primary', textContent: e.tool === 'ExitPlanMode' ? 'Start building' : 'Allow', onclick: () => resolve(node, e.id, { decision: 'allow' }) }),
    e.canAlways && el('button', { textContent: e.tool.endsWith('see_screen') ? 'Allow in this chat' : 'Always allow', onclick: () => resolve(node, e.id, { decision: 'always' }) }),
    refuse(node, e)));
}

function drawQuestions(node, e) {
  const form = el('form', {}, ...e.questions.map((question, i) => {
    const type = question.multiSelect ? 'checkbox' : 'radio';
    const other = el('input', { className: 'other', placeholder: 'Or type your own answer', ariaLabel: 'Your own answer' });
    return el('fieldset', {}, el('legend', { textContent: question.question }),
      ...question.options.map((o) => el('label', { className: 'option' }, el('input', { type, name: `q${i}`, value: o.label }),
        el('span', {}, o.label, o.description && el('small', { textContent: o.description })))), other);
  }));
  form.append(el('div', { className: 'row' }, el('button', { className: 'primary', textContent: 'Answer' }),
    el('button', { type: 'button', textContent: 'Skip', onclick: () => resolve(node, e.id, { decision: 'deny', message: 'The user skipped the question.' }) })));
  form.onsubmit = (event) => {
    event.preventDefault();
    const answers = {};
    form.querySelectorAll('fieldset').forEach((set, i) => {
      const own = set.querySelector('.other').value.trim();
      const picked = [...set.querySelectorAll(':checked')].map((x) => x.value);
      const all = e.questions[i].multiSelect ? [...picked, ...(own ? [own] : [])] : own ? [own] : picked;
      if (all.length) answers[e.questions[i].question] = all.join(', ');
    });
    if (Object.keys(answers).length < e.questions.length) return toast('Answer each question, or skip.');
    resolve(node, e.id, { decision: 'allow', answers });
  };
  if (me.role !== 'user') form.querySelectorAll('input, button').forEach((n) => { n.disabled = true; });
  node.append(form);
}

function drawResolved(node, request, e) {
  node.classList.add('done');
  const what = { allow: 'Allowed', always: 'Always allowed', deny: 'Not allowed', cancelled: 'Cancelled', answered: 'Answered' }[e.decision];
  if (request?.t === 'ask') {
    node.replaceChildren(...(e.answers ? Object.entries(e.answers).map(([k, v]) => el('div', {}, `${k} `, el('strong', { textContent: v }))) : [e.decision === 'deny' ? 'Skipped' : what]));
  } else {
    node.replaceChildren(`${what}: ${toolName(request?.tool ?? '')} `, el('code', { textContent: summary(request?.input) }), e.message ? el('div', { textContent: e.message }) : '');
  }
}

on('new-chat', 'click', async () => {
  opening += 1; // Forget a chat that is still loading.
  chat = null;
  attached = [];
  localStorage.removeItem('chat');
  panel.reset();
  openTab('chat');
  $('text').value = '';
  grow();
  renderAttached();
  await loadProjects();
  renderChat();
  renderList();
  $('log').scrollTop = 0;
  $('text').focus();
});
async function connectClaude() {
  const title = await ask({ title: 'Connect another Claude', text: 'For a Claude in a terminal or app elsewhere. It joins by this name.', value: 'My Claude' });
  if (!title) return;
  const made = await post('/api/chats', { kind: 'bridge', title });
  await loadChats();
  await openChat(made.id);
}
async function rename({ id, title: value }) {
  const title = await ask({ title: 'Rename chat', value, ok: 'Rename' });
  if (title) await api(`/api/chats/${id}`, { method: 'PATCH', body: { title } });
}
on('chat-title', 'click', () => rename(chat));
on('chat-delete', 'click', async () => {
  if (await ask({ title: 'Delete this chat?', text: 'The conversation is removed for good. Files Claude made stay where they are.', ok: 'Delete', danger: true })) {
    localStorage.removeItem(`draft:${chat.id}`);
    await api(`/api/chats/${chat.id}`, { method: 'DELETE' });
  }
});
const patch = (body) => api(`/api/chats/${chat.id}`, { method: 'PATCH', body });
// Before a chat exists, choices are kept for when it starts.
async function set(body) {
  // Full access is never carried over to the next chat.
  if (!chat || body.mode !== 'bypassPermissions') remember(body);
  if (chat) await patch(body).finally(renderBar); else renderBar();
}
on('mode', 'change', async () => {
  if ($('mode').value === 'bypassPermissions' && !await ask({ title: 'Give Claude full access?', text: 'In this chat, Claude will run any command and change any file without asking you first.', ok: 'Give full access', danger: true })) return renderBar();
  await set({ mode: $('mode').value });
});
on('chat-pin', 'click', () => patch({ pinned: !chat.pinned }));
on('model', 'change', () => set({ model: $('model').value }));
on('effort', 'change', () => set({ effort: $('effort').value }));
on('chat-tasks', 'click', async () => {
  const id = chat.id, task = await ask({ title: 'Running in the background', text: 'Choose one to stop it.', choices: chat.background.map((t) => ({ value: t.id, label: t.text || 'Command', hint: 'Stop' })) });
  if (task) await post(`/api/chats/${id}/stop-task`, { task });
});
on('chat-context', 'click', async () => {
  const id = chat.id, { limits } = await api('/api/claude');
  const plan = (limits ?? []).map((l) => `${l.name}: ${l.percent}% used${l.resets ? `, resets ${new Date(l.resets).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}.`).join(' ');
  const go = await ask({ title: `This chat is ${chat.context}% full`, text: `Claude summarizes old messages by itself when it fills up.${plan ? ` Your Claude plan: ${plan}` : ''}`, choices: [{ value: 'compact', label: 'Summarize now', hint: 'Frees up room. Fine details from earlier may be lost.' }] });
  if (go) await post(`/api/chats/${id}/send`, { text: '/compact' });
});
on('folder', 'click', async () => {
  const path = await pickFolder(cwd());
  if (!path || path === cwd()) return;
  if (!chat) return choose(path);
  if (chat.events.length && !await ask({ title: 'Change the project?', text: 'Claude starts fresh in the new folder and won\'t remember earlier messages in this chat.', ok: 'Change' })) return;
  await patch({ cwd: path });
  panel.reset();
});
on('stop', 'click', () => post(`/api/chats/${chat.id}/stop`));

function grow() {
  $('text').style.height = 'auto';
  $('text').style.height = `${$('text').scrollHeight + 2}px`;
}
$('text').addEventListener('input', () => { grow(); if (chat) localStorage.setItem(`draft:${chat.id}`, $('text').value); });

// ---------- @files and /commands ----------

let hints = [], picked = 0, hinting = 0;
function drawHints() {
  $('suggest').hidden = !hints.length;
  $('suggest').replaceChildren(...hints.map((h, i) => {
    const b = el('button', { type: 'button', role: 'option', onclick: () => useHint(i) }, el('span', { textContent: h.show }), h.text && el('small', { textContent: h.text }));
    b.setAttribute('aria-selected', i === picked);
    return b;
  }));
  $('suggest').children[picked]?.scrollIntoView({ block: 'nearest' });
}
async function suggest() {
  const mine = hinting += 1, before = $('text').value.slice(0, $('text').selectionStart);
  let next = [];
  const file = /(?:^|\s)@(\S*)$/.exec(before), command = /^\/([\w:-]*)$/.exec(before);
  if (me.role === 'user' && chat?.kind !== 'bridge') {
    if (command) next = offers.commands.filter((c) => c.name.toLowerCase().includes(command[1].toLowerCase())).sort((a, b) => b.name.startsWith(command[1]) - a.name.startsWith(command[1])).slice(0, 30).map((c) => ({ show: `/${c.name}`, text: c.text, from: 0, put: `/${c.name} ` }));
    else if (file) next = (await api(`/api/find?cwd=${q(cwd())}&q=${q(file[1])}`).catch(() => [])).map((f) => ({ show: f, from: before.length - file[1].length - 1, put: `@${/\s/.test(f) ? `"${f}"` : f} ` }));
  }
  if (mine !== hinting) return;
  hints = next; picked = 0;
  drawHints();
}
function useHint(i) {
  const { from, put } = hints[i], t = $('text');
  t.setRangeText(put, from, t.selectionStart, 'end');
  hints = [];
  drawHints();
  t.dispatchEvent(new Event('input'));
  t.focus();
}
$('text').addEventListener('input', suggest);
$('text').addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== $('text')) { hints = []; drawHints(); } }, 150));
$('text').addEventListener('keydown', (e) => {
  if (!hints.length || e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') picked = (picked + (e.key === 'ArrowDown' ? 1 : hints.length - 1)) % hints.length;
  else if (e.key === 'Escape') hints = [];
  else if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); return useHint(picked); } else return;
  e.preventDefault();
  drawHints();
});
$('text').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  const wait = e.metaKey || e.ctrlKey;
  if (!wait && !KEYBOARD) return;
  e.preventDefault();
  submit(!wait);
});
on('queue', 'click', () => submit(false));
let interrupt = true;
function submit(now) { interrupt = now; $('composer').requestSubmit(); }
on('composer', 'submit', async (e) => {
  e.preventDefault();
  const now = interrupt;
  interrupt = true;
  const text = $('text').value.trim();
  if ((!text && !attached.length) || $('send').disabled) return;
  $('send').disabled = true;
  try {
    const files = attached;
    if (!chat) {
      const made = await post('/api/chats', { kind: 'local', ...setup });
      // Full access was for this one chat.
      if (setup.mode === 'bypassPermissions') remember({ mode: 'auto' });
      await loadChats();
      await openChat(made.id);
      $('text').value = text;
    }
    const id = chat.id;
    if (me.role === 'agent') await post(`/api/bridge/${id}/say`, { text });
    else await post(`/api/chats/${id}/send`, { text, files, now });
    localStorage.removeItem(`draft:${id}`);
    if (chat?.id === id) { $('text').value = ''; attached = []; renderAttached(); grow(); }
  } finally { $('send').disabled = false; }
});

function renderAttached() {
  $('attached').replaceChildren(...attached.map((f) => el('span', { className: 'file-chip' }, PICTURE.test(f) && thumb(f), short(f), ' ',
    el('button', { type: 'button', className: 'icon', textContent: '✕', ariaLabel: `Remove ${f}`, onclick: () => { attached = attached.filter((x) => x !== f); renderAttached(); } }))));
}
async function upload(list, dir) {
  const paths = [];
  for (const file of list) {
    toast(`Uploading ${file.name}…`);
    paths.push((await api(`/api/files/upload?dir=${q(dir ?? '')}&name=${q(file.name)}`, { method: 'PUT', raw: file })).path);
  }
  if (paths.length) toast(paths.length === 1 ? 'Uploaded.' : `Uploaded ${paths.length} files.`);
  return paths;
}
async function attach(list) {
  const id = chat?.id, paths = await upload(list);
  if (chat?.id === id) { attached.push(...paths); renderAttached(); }
}
$('attach').addEventListener('click', () => $('attach-input').click());
on('attach-input', 'change', async (e) => { const list = [...e.target.files]; e.target.value = ''; await attach(list); });
on('text', 'paste', async (e) => { if (me.role === 'user' && e.clipboardData.files.length) { e.preventDefault(); await attach([...e.clipboardData.files]); } });
function dropZone(id, fn) {
  $(id).addEventListener('dragover', (e) => { if (me.role === 'user') { e.preventDefault(); $(id).classList.add('drop'); } });
  $(id).addEventListener('dragleave', () => $(id).classList.remove('drop'));
  on(id, 'drop', async (e) => { e.preventDefault(); $(id).classList.remove('drop'); if (me.role === 'user') await fn([...e.dataTransfer.files]); });
}
dropZone('composer', attach);

// ---------- files ----------

let folder = null, editing = null;

async function openFolder(path) {
  folder = await api(`/api/files?path=${q(path)}`);
  localStorage.setItem('folder', folder.path);
  $('file-path').value = folder.path;
  $('file-up').disabled = !folder.parent;
  const join = (name) => `${folder.path === '/' ? '' : folder.path}/${name}`;
  const shown = folder.entries.filter((f) => $('file-hidden').checked || !f.name.startsWith('.'));
  const act = (fn) => async () => { try { await fn(); } catch (err) { toast(err.message); } };
  $('file-list').replaceChildren(...shown.map((f) => el('div', { className: 'file' },
    el('button', { className: `open${f.dir ? ' dir' : ''}`, textContent: f.name + (f.dir ? '/' : ''), title: f.name, disabled: f.broken, onclick: act(() => (f.dir ? openFolder(join(f.name)) : openFile(join(f.name)))) }),
    el('span', { className: 'size', textContent: f.dir ? '' : bytes(f.size) }),
    el('span', { className: 'time', textContent: f.mtime ? new Date(f.mtime).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '' }),
    el('span', { className: 'actions' },
      !f.dir && el('button', { textContent: 'Download', onclick: () => download(join(f.name)) }),
      el('button', { textContent: 'Rename', onclick: act(async () => {
        const name = await ask({ title: 'Rename or move', text: 'Edit the name, or the folder to move it.', value: join(f.name), ok: 'Rename' });
        if (name && name !== join(f.name)) { await post('/api/files/move', { from: join(f.name), to: name }); await openFolder(folder.path); }
      }) }),
      el('button', { className: 'danger', textContent: 'Delete', onclick: act(async () => {
        if (await ask({ title: `Move “${f.name}” to the trash?`, text: 'You can restore it from the trash on the PC\'s desktop.', ok: 'Move to trash', danger: true })) {
          await post('/api/files/trash', { path: join(f.name) });
          await openFolder(folder.path);
        }
      }) })))));
  if (!shown.length) $('file-list').append(el('p', { className: 'note', textContent: folder.entries.length ? 'Only hidden files here. Tick “Hidden” to see them.' : 'This folder is empty. Drop files here to upload them.' }));
}
const download = (path) => { el('a', { href: fileUrl('download?', path), download: '' }).click(); };

async function openFile(path) {
  const file = await api(`/api/files/read?path=${q(path)}`);
  editing = { ...file, dirty: false };
  $('editor').hidden = false;
  showPreview(false);
  $('edit-preview').hidden = !file.html;
  $('edit-text').hidden = $('edit-save').hidden = file.kind !== 'text';
  $('preview').hidden = file.kind === 'text';
  $('preview').classList.toggle('page', file.kind === 'pdf');
  if (file.kind !== 'text') $('preview').replaceChildren(file.kind === 'image' ? el('img', { src: fileUrl('download?inline&', path), alt: path })
    : file.kind === 'video' || file.kind === 'audio' ? el(file.kind, { src: fileUrl('download?inline&', path), controls: true })
    : file.kind === 'pdf' ? el('iframe', { src: fileUrl('preview?', path), title: path })
    : el('p', { className: 'note', textContent: `This file can't be edited here (${bytes(file.size)}). It isn't plain text, or it's over 2 MB. You can download it.` }));
  if (file.kind === 'text') {
    // Text boxes turn Windows line endings into plain ones. Remember, to put them back.
    editing.crlf = file.text.includes('\r\n');
    $('edit-text').value = file.text;
    $('edit-text').scrollTop = 0;
    $('edit-text').setSelectionRange(0, 0);
    $('edit-text').focus();
  }
  editName();
}
function showPreview(on) {
  $('edit-preview').textContent = on ? 'Edit' : 'Preview';
  $('edit-text').hidden = on;
  $('preview').hidden = !on;
  $('preview').classList.toggle('page', on);
  // The sandbox seals off whatever the page tries to do.
  $('preview').replaceChildren(...(on ? [Object.assign(el('iframe', { title: `Preview of ${editing.path}` }), { sandbox: 'allow-scripts', src: fileUrl('preview?', editing.path) })] : []));
}
on('edit-preview', 'click', async () => {
  const show = $('preview').hidden;
  if (show && editing.dirty) await save();
  if (!show || !editing.dirty) showPreview(show);
});
const editName = () => { $('edit-name').textContent = `${short(editing.path)}${editing.dirty ? ' (not saved)' : ''}`; };
async function save(mtime = editing.mtime) {
  const file = editing, value = $('edit-text').value;
  try {
    const saved = await post('/api/files/write', { path: file.path, text: file.crlf ? value.replace(/\n/g, '\r\n') : value, mtime });
    file.mtime = saved.mtime;
    if (editing === file) { file.dirty = $('edit-text').value !== value; editName(); }
    toast('Saved.');
  } catch (err) {
    if (err.status !== 409) throw err;
    if (await ask({ title: 'This file changed', text: 'Something else changed it since you opened it, maybe Claude. Saving replaces that version with yours.', ok: 'Replace it', danger: true })) await save('force');
  }
}
$('edit-text').addEventListener('input', () => { if (!editing.dirty) { editing.dirty = true; editName(); } });
$('edit-text').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save().catch((err) => toast(err.message)); }
});
on('edit-save', 'click', () => save());
on('edit-download', 'click', () => download(editing.path));
on('edit-close', 'click', async () => {
  if (editing.dirty && !await ask({ title: 'Close without saving?', text: 'Your changes to this file will be lost.', ok: 'Close', danger: true })) return;
  editing = null;
  $('editor').hidden = true;
  await openFolder(folder.path);
});
addEventListener('beforeunload', (e) => { if (editing?.dirty) e.preventDefault(); });
on('file-up', 'click', () => openFolder(folder.parent));
on('file-path', 'change', () => openFolder($('file-path').value));
on('file-hidden', 'change', () => openFolder(folder.path));
$('file-upload').addEventListener('click', () => $('file-input').click());
const uploadHere = async (list) => { const dir = folder.path; await upload(list, dir); if (folder.path === dir) await openFolder(dir); };
on('file-input', 'change', async (e) => { const list = [...e.target.files]; e.target.value = ''; await uploadHere(list); });
dropZone('file-list', uploadHere);
on('file-new', 'click', async () => {
  const name = await ask({ title: 'New file', value: 'notes.txt', ok: 'Create' });
  if (!name) return;
  const { path } = await post('/api/files/write', { path: `${folder.path}/${name}`, text: '' });
  await openFile(path);
});
on('file-mkdir', 'click', async () => {
  const name = await ask({ title: 'New folder', value: 'New folder', ok: 'Create' });
  if (name) { await post('/api/files/mkdir', { path: `${folder.path}/${name}` }); await openFolder(folder.path); }
});

// Opens a file from the chat in the Files tab, to change it.
async function editFile(path) {
  if (editing?.dirty) { openTab('files'); return toast('Save or close the file you have open first.'); }
  openTab('files');
  await openFolder(path.slice(0, path.lastIndexOf('/')) || '/');
  await openFile(path);
}
panel = createPanel({ $, el, api, post, q, ask, toast, short, bytes, fileUrl, markdown, cwd, write, editFile, look,
  lastSite: () => { const e = chat?.events.findLast((x) => x.t === 'site'); return e && (e.port ? { port: e.port } : { path: e.path }); } });

// ---------- terminal ----------

let terms = [], term = null;
const KEYS = { esc: '\x1b', tab: '\t', ctrlc: '\x03', up: '\x1b[A', down: '\x1b[B' };

async function loadTerminals() {
  terms = await api('/api/terminals');
  if (!terms.length) terms = [await post('/api/terminals')];
  await openTerm(terms.some((t) => t.id === term?.id) ? term.id : terms[0].id);
}
function renderTermTabs() {
  $('term-tabs').replaceChildren(...terms.map((t) => {
    const b = el('button', { textContent: t.title, onclick: () => openTerm(t.id).catch((err) => toast(err.message)) });
    if (t.id === term?.id) b.setAttribute('aria-current', 'true');
    return b;
  }));
}
async function openTerm(id) {
  term?.view.dispose();
  const view = new Terminal({ fontFamily: 'ui-monospace, "SF Mono", "DejaVu Sans Mono", Menlo, monospace', fontSize: 14, cursorBlink: true, scrollback: 5000, theme: { background: '#101311', foreground: '#e8ebe7' } });
  const fit = new FitAddon();
  view.loadAddon(fit);
  $('term').replaceChildren();
  view.open($('term'));
  // `pos` is null until the snapshot arrives; output before that is held back.
  const mine = term = { id, view, fit, pos: null, held: [], out: '', sending: false };
  renderTermTabs();
  view.onData((data) => typeKeys(mine, data));
  view.onResize(({ cols, rows }) => post(`/api/terminals/${id}/resize`, { cols, rows }).catch(() => {}));
  const snap = await api(`/api/terminals/${id}`);
  if (term !== mine) return;
  // Replayed output can contain queries that make the terminal "type" a reply. Ignore those.
  mine.replaying = true;
  view.write(snap.buffer, () => { mine.replaying = false; });
  mine.pos = snap.pos;
  mine.held.forEach(termOutput);
  fit.fit();
  post(`/api/terminals/${id}/resize`, { cols: view.cols, rows: view.rows }).catch(() => {});
  view.focus();
}
// One request at a time, so fast typing can't arrive out of order.
async function typeKeys(t, data) {
  if (t.replaying) return;
  t.out += data;
  if (t.sending) return;
  t.sending = true;
  try {
    while (t.out) { const chunk = t.out; t.out = ''; await post(`/api/terminals/${t.id}/input`, { data: chunk }); }
  } catch (err) { t.out = ''; toast(err.message); } finally { t.sending = false; }
}
function termOutput(m) {
  if (m.id !== term?.id) return;
  if (term.pos === null) term.held.push(m);
  else if (m.pos > term.pos) { term.view.write(m.data); term.pos = m.pos; }
}
function termExit(id) {
  terms = terms.filter((t) => t.id !== id);
  if (term?.id === id) {
    term.view.dispose();
    term = null;
    if (terms.length) openTerm(terms[0].id).catch(() => {});
    else $('term').replaceChildren(el('p', { className: 'note', textContent: 'No terminals are open.' }));
  }
  renderTermTabs();
}
on('term-new', 'click', async () => { const t = await post('/api/terminals'); terms.push(t); await openTerm(t.id); });
on('term-close', 'click', async () => { if (term) await api(`/api/terminals/${term.id}`, { method: 'DELETE' }); });
$('term-keys').addEventListener('click', (e) => { const k = KEYS[e.target.dataset.key]; if (k && term) { typeKeys(term, k); term.view.focus(); } });
new ResizeObserver(() => { if (tab === 'terminal' && term) term.fit.fit(); }).observe($('term'));

// ---------- screen ----------

let rfb = null, screenTry = 0;

function screenNote(text) {
  $('screen').replaceChildren(el('p', { className: 'note', textContent: text }));
}
function screenState(on, text) {
  $('screen-status').textContent = text;
  $('screen-tools').hidden = !on;
  $('screen-connect').textContent = on ? 'Disconnect' : 'Connect';
}
async function connectScreen() {
  if (rfb) return;
  const ticket = screenTry += 1;
  screenState(false, 'Connecting…');
  $('screen').replaceChildren();
  try {
    const [{ default: RFB }, status] = await Promise.all([import('/vendor/novnc/core/rfb.js'), api('/api/screen')]);
    if (ticket !== screenTry) return;
    if (!status.ready) { screenState(false, 'Not available'); screenNote(status.reason); return; }
    const mine = rfb = new RFB($('screen'), `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/screen/connect`, { shared: true });
    mine.scaleViewport = $('screen-fit').checked;
    mine.viewOnly = $('screen-watch').checked;
    mine.background = '#101311';
    mine.addEventListener('connect', () => { if (rfb === mine) { screenState(true, `Controlling ${me.host}`); mine.focus(); } });
    mine.addEventListener('disconnect', (e) => {
      if (rfb !== mine) return;
      rfb = null;
      screenState(false, 'Disconnected');
      screenNote(e.detail.clean ? 'The PC ended the connection. The desktop may have signed out.' : 'The connection dropped. Press Connect to try again.');
    });
    // Text copied on the PC lands on this device's clipboard, when the browser allows it.
    mine.addEventListener('clipboard', (e) => navigator.clipboard?.writeText(e.detail.text).catch(() => {}));
  } catch (err) {
    if (ticket === screenTry) { screenState(false, 'Not connected'); screenNote(err.message); }
  }
}
function disconnectScreen() {
  screenTry += 1;
  const old = rfb;
  rfb = null;
  old?.disconnect();
  screenState(false, '');
}
on('screen-connect', 'click', async () => {
  if (!rfb) return connectScreen();
  disconnectScreen();
  screenNote('Press Connect to see the PC\'s screen.');
});
$('screen-fit').addEventListener('change', () => { if (rfb) rfb.scaleViewport = $('screen-fit').checked; });
$('screen-watch').addEventListener('change', () => { if (rfb) rfb.viewOnly = $('screen-watch').checked; });
on('screen-full', 'click', () => (document.fullscreenElement ? document.exitFullscreen() : $('screen').requestFullscreen()));
const sendText = (text) => {
  for (const c of text) {
    const code = c.codePointAt(0);
    // Keys are named by X11 numbers: Latin letters match, the rest are offset.
    rfb?.sendKey(c === '\n' ? 0xff0d : c === '\t' ? 0xff09 : code < 0x100 ? code : 0x1000000 + code);
  }
};
on('screen-paste', 'click', async () => {
  const text = await ask({ title: 'Send text to the PC', text: 'It is typed wherever the cursor is on the PC.', value: '', ok: 'Send' });
  if (text) sendText(text);
});
// Phones only show a keyboard for a text box, so type into a hidden one.
$('screen-keys').addEventListener('click', () => { $('screen-input').value = ' '; $('screen-input').focus(); });
$('screen-input').addEventListener('input', () => {
  const { value } = $('screen-input');
  if (value === '') rfb?.sendKey(0xff08); else sendText(value.slice(1));
  $('screen-input').value = ' ';
});

// ---------- notifications and instructions ----------

const canNotify = 'Notification' in globalThis && isSecureContext;
function notifyButton() {
  $('notify').hidden = !canNotify || Notification.permission !== 'default';
}
on('notify', 'click', async () => {
  if (await Notification.requestPermission() === 'granted') toast('You\'ll hear when Claude needs you or finishes, while MyAI is open in a tab.');
  notifyButton();
});
function notify(item, m) {
  if (!canNotify || Notification.permission !== 'granted' || !document.hidden || me.role !== 'user') return;
  const why = m.type === 'state' && !m.running ? 'Claude finished.'
    : m.type === 'event' && m.event.t === 'perm' ? 'Claude needs your permission.'
      : m.type === 'event' && m.event.t === 'ask' ? 'Claude has a question.'
        : m.type === 'event' && m.event.t === 'text' && item.kind === 'bridge' ? 'New message from Claude.' : null;
  if (!why) return;
  const n = new Notification(item.title, { body: why, tag: item.id, icon: '/icon.svg' });
  n.onclick = () => { window.focus(); openTab('chat'); openChat(item.id).catch(() => {}); };
}
// Claude Code reads this file at the start of every chat.
on('instructions', 'click', async () => {
  const dir = `${me.home}/.claude`, path = `${dir}/CLAUDE.md`;
  try { await api(`/api/files/read?path=${q(path)}`); } catch (err) {
    if (err.status !== 404) throw err;
    await post('/api/files/mkdir', { path: dir }).catch(() => {});
    await post('/api/files/write', { path, text: '# Instructions for Claude\n\nWrite here how you want Claude to work. It reads this in every chat.\n' });
  }
  openTab('files');
  await openFolder(dir);
  await openFile(path);
});

// ---------- system ----------

async function loadSystem() {
  const s = await api('/api/system');
  $('sys-host').textContent = s.host;
  notifyButton();
  const meter = (name, value, text) => el('div', { className: 'meter' }, el('div', {}, el('span', { textContent: name }), el('span', { textContent: text })), el('progress', { max: 100, value, ariaLabel: name }));
  // Memory is sold in units of 1024, disks in units of 1000.
  const part = (name, x, step) => meter(name, (100 * x.used) / x.total, `${bytes(x.used, step)} of ${bytes(x.total, step)}`);
  const h = Math.floor(s.uptime / 3600);
  $('system').replaceChildren(
    meter(s.cpu.name, s.cpu.use, `${s.cpu.use}% of ${s.cpu.cores} threads`), part('Memory', s.memory, 1024), part('Disk', s.disk),
    ...(s.gpu ? [meter(s.gpu.name, s.gpu.use, `${s.gpu.use}%, ${s.gpu.temp} °C`), part('Graphics memory', s.gpu, 1024)] : []),
    el('p', { className: 'note', textContent: `On for ${h >= 48 ? `${Math.floor(h / 24)} days` : h ? `${h} h` : `${Math.floor(s.uptime / 60)} min`}.` }));
}
const FAN = {
  'force-on': ['Force on', 'Full speed, all the time.'],
  on: ['On', 'A steady medium speed.'],
  auto: ['Auto', 'The PC decides, as it does without MyAI.'],
  off: ['Off', 'Fans stop. They turn slowly if something gets warm (70 °C), then stop again.'],
  'force-off': ['Force off', 'Fans stay stopped until a part gets close to its limit (85 °C). Then they come back until it cools.'],
};
let hardwareBusy = false;
// ---------- updating MyAI ----------

let updating = false;
function drawUpdate(...parts) {
  if (updating && !parts.length) return;
  $('update').replaceChildren(el('h2', { textContent: 'MyAI' }), ...(parts.length ? parts : [el('button', { type: 'button', textContent: 'Check for updates', onclick: () => findUpdate().catch((err) => { drawUpdate(); toast(err.message); }) })]));
}
async function findUpdate() {
  drawUpdate(el('p', { className: 'note', textContent: 'Looking for updates…' }));
  const { changes, version } = await api('/api/update');
  if (!changes.length) return drawUpdate(el('p', { className: 'note', textContent: `You have the newest version (${version}).` }));
  drawUpdate(el('p', { textContent: 'What\'s new:' }), el('ul', {}, ...changes.map((c) => el('li', { textContent: c }))), el('button', { type: 'button', className: 'primary', textContent: 'Update', onclick: () => update().catch((err) => toast(err.message)) }));
}
async function update() {
  const busy = chats.filter((c) => c.kind !== 'bridge' && c.running).length;
  const password = await ask({ title: 'Update MyAI?', text: `MyAI restarts, which ends open terminals and websites Claude is running.${busy ? ` Claude is working in ${busy === 1 ? 'a chat' : `${busy} chats`} and will be cut off.` : ''} Type this PC's password, the one for signing in to Xubuntu.`, value: '', secret: true, ok: 'Update' });
  if (!password) return;
  await followUpdate(await post('/api/update', { password }));
}
async function followUpdate({ at }) {
  updating = true;
  const began = Date.now();
  try {
    for (;;) {
      // While MyAI restarts there is no answer, which is fine.
      const p = await api('/api/update/progress').catch((err) => ({ state: err.status === 401 ? 'out' : 'away' }));
      if (p.state === 'out') return;
      if (p.at < at) p.state = 'running'; // still the previous update's result
      if (p.state === 'done') { sessionStorage.setItem('updated', '1'); return location.reload(); }
      if (p.state === 'failed') return drawUpdate(el('p', { className: 'warn', textContent: `The update didn't finish. ${p.why ?? ''}` }), el('pre', { textContent: p.log ?? '' }), el('button', { type: 'button', textContent: 'Check again', onclick: () => findUpdate().catch((err) => toast(err.message)) }));
      if (Date.now() - began > 30 * 60_000) return drawUpdate(el('p', { className: 'warn', textContent: 'This is taking too long. On the PC, see: /var/lib/myai-update/log' }));
      drawUpdate(el('p', { className: 'row' }, el('span', { className: 'spin' }), p.state === 'away' ? 'MyAI is restarting…' : 'Updating. This can take a few minutes.'), p.log && el('pre', { textContent: p.log }));
      await new Promise((r) => { setTimeout(r, 2500); });
    }
  } finally { updating = false; }
}
if (sessionStorage.getItem('updated')) { sessionStorage.removeItem('updated'); toast('MyAI is up to date.'); }

async function loadHardware(change) {
  if (change) hardwareBusy = true;
  let h;
  try {
    h = change ? await post('/api/hardware', change) : await api('/api/hardware');
  } catch (err) {
    if (change) throw err;
    $('hardware').hidden = false;
    $('hardware').replaceChildren(el('h2', { textContent: 'Noise and lights' }), el('p', { className: 'note', textContent: err.message }));
    return;
  } finally { if (change) hardwareBusy = false; }
  // Don't redraw the times while somebody is typing one.
  if ($('hardware').contains(document.activeElement) && document.activeElement.type === 'time' && !change) return;
  const focus = document.activeElement?.dataset?.focus;
  const set = (body) => async () => { try { await loadHardware(body()); } catch (err) { toast(err.message); loadHardware(); } };
  const segment = (key, label, on, body, before) => {
    const b = el('button', { type: 'button', textContent: label, onclick: async () => { if (!before || await before()) await set(() => body)(); } });
    b.dataset.focus = key;
    b.setAttribute('aria-pressed', on);
    return b;
  };
  const from = el('input', { type: 'time', value: h.night.from, ariaLabel: 'Night starts', required: true });
  const to = el('input', { type: 'time', value: h.night.to, ariaLabel: 'Night ends', required: true });
  const night = el('input', { type: 'checkbox', checked: h.night.on });
  night.dataset.focus = 'night';
  const saveNight = set(() => ({ night: { on: night.checked, from: from.value, to: to.value } }));
  for (const input of [from, to, night]) input.onchange = () => { if (from.value && to.value) saveNight(); };
  const temps = Object.entries(h.temps).map(([k, t]) => `${{ cpu: 'Processor', gpu: 'Graphics card', disk: 'Disk' }[k]} ${Math.round(t)} °C`).join(', ');
  $('hardware').hidden = false;
  $('hardware').replaceChildren(
    el('h2', { textContent: 'Fans' }),
    el('div', { className: 'segments' }, ...Object.entries(FAN).map(([key, [label]]) => segment(key, label, h.fan === key, { fan: key }, key === 'force-off' && (() =>
      ask({ title: 'Force the fans off?', text: 'Parts will run hot, and the PC may slow down. Fans only come back when something is close to its limit. “Off” is almost as quiet and easier on the PC.', ok: 'Force off', danger: true }))))),
    el('p', { className: 'note', textContent: `${FAN[h.fan][1]}${h.night_now ? ' Night mode chose this.' : ''}` }),
    ...(h.note ? [el('p', { className: 'warn', textContent: h.note })] : []),
    ...h.fans.map((f) => {
      const box = el('input', { type: 'checkbox', checked: !f.skip, disabled: f.pump, onchange: set(() => ({ skip: h.fans.filter((x) => (x.id === f.id ? !x.skip : x.skip)).map((x) => x.id) })) });
      box.dataset.focus = f.id;
      return el('label', { className: 'fan-row' }, box, el('span', { className: 'grow', textContent: f.label + (f.pump ? ' (left alone, for safety)' : '') }), el('span', { textContent: f.rpm == null ? '' : f.rpm ? `${f.rpm} rpm` : 'stopped' }));
    }),
    ...(h.fans.length ? [] : [el('p', { className: 'note', textContent: 'Linux can\'t see this motherboard\'s fan controls. Set a silent fan curve in the BIOS instead.' })]),
    ...(h.gpu_fan == null ? [] : [el('div', { className: 'fan-row' }, el('span', { className: 'grow', textContent: 'Graphics card (stops by itself when cool)' }), el('span', { textContent: h.gpu_fan ? `${h.gpu_fan}%` : 'stopped' }))]),
    el('p', { className: 'note', textContent: temps }),
    el('h2', { textContent: 'Lights' }),
    el('div', { className: 'segments' }, segment('lights-on', 'On', h.lights, { lights: true }), segment('lights-off', 'Off', !h.lights, { lights: false })),
    el('p', { className: 'note', textContent: h.lights_busy ? 'Changing the lights…' : h.light_error ?? (h.light_devices ? h.light_devices.length ? `Controls: ${h.light_devices.join(', ')}.` : 'No controllable lights were found.' : '') }),
    el('h2', { textContent: 'Night mode' }),
    el('label', { className: 'check' }, night, 'Every night, turn fans and lights off'),
    el('div', { className: 'row' }, 'From', from, 'to', to),
    el('p', { className: 'note', textContent: 'Claude and your chats keep running. Anything you change by hand during the night wins until morning.' }));
  if (focus) $('hardware').querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus();
}

setInterval(() => { if (tab === 'system' && !hardwareBusy && !document.hidden && !$('app').hidden) loadHardware().catch(() => {}); }, 4000);
setInterval(() => { if (tab === 'system' && !document.hidden && !$('app').hidden) loadSystem().catch(() => {}); }, 4000);

start().catch((err) => { if (err.status !== 401) { showLogin(); $('login-error').textContent = err.message; } });
