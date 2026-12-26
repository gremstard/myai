import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
import { Terminal } from '/vendor/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit.mjs';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};
const q = encodeURIComponent;
// The demo swaps this out, because it has no server behind it.
const fileUrl = globalThis.myaiFileUrl ?? ((kind, path) => `/api/files/${kind}path=${q(path)}`);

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
function ask({ title, text = '', value, ok = 'OK', danger, choices }) {
  const d = $('dialog'), input = d.querySelector('input'), okButton = d.querySelector('[value=ok]');
  d.querySelector('h2').textContent = title;
  d.querySelector('p').textContent = text;
  d.querySelector('p').hidden = !text;
  input.hidden = value === undefined;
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
      if (!d.returnValue) resolve(null);
      else resolve(choices ? d.returnValue : value === undefined ? true : input.value.trim());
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
  return el('div', { className: 'reply' }, body, copyButton(text));
}
const markdown = (text) => el('div', {
  className: 'md',
  innerHTML: DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), { FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style', 'class', 'id'] }),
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
    const item = chats.find((c) => c.id === m.chat);
    if (item && m.type === 'state') item.running = m.running;
    if (item && m.type === 'online') item.online = m.online;
    if (item && m.type === 'event') item.updated = m.event.at;
    if (item) notify(item, m);
    if (m.type !== 'delta') renderList();
    if (!chat || m.chat !== chat.id) return;
    if (m.type === 'event') addEvent(m.event);
    if (m.type === 'delta') { chat.partial += m.text; drawPartial(); }
    if (m.type === 'state') { chat.running = m.running; if (!m.running) { chat.partial = ''; drawPartial(); } renderBar(); }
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
    if (tab === 'system') await Promise.all([loadSystem(), loadHardware()]);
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
      el('span', { className: 'name', textContent: c.title }), tag && el('span', { className: 'tag', textContent: tag }));
    if (c.id === chat?.id) button.setAttribute('aria-current', 'true');
    return el('li', {}, button);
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
  if (switching) { attached = []; renderAttached(); $('text').value = localStorage.getItem(`draft:${id}`) ?? ''; grow(); }
  localStorage.setItem('chat', id);
  renderChat(keepScroll);
  renderList();
}

function renderBar() {
  const agent = me.role === 'agent';
  $('chat-title').textContent = chat?.title ?? '';
  $('chat-title').disabled = agent;
  $('chat-delete').hidden = $('chat-pin').hidden = !chat || agent;
  $('chat-pin').textContent = chat?.pinned ? 'Unpin' : 'Pin';
  // With no chat open, sending a message starts one.
  $('composer').hidden = !chat && agent;
  if (!chat) {
    $('chat-status').textContent = '';
    $('stop').hidden = $('local-options').hidden = true;
    $('text').placeholder = 'Message Claude';
    return;
  }
  const bridge = chat.kind === 'bridge';
  $('chat-status').textContent = bridge ? (agent ? 'You are replying as Claude' : chat.online ? 'Claude is connected' : 'Claude is away') : chat.running ? 'Working…' : '';
  $('stop').hidden = bridge || !chat.running;
  $('local-options').hidden = bridge;
  $('mode').value = chat.mode;
  $('mode').classList.toggle('full', chat.mode === 'bypassPermissions');
  if (![...$('model').options].some((o) => o.value === chat.model)) $('model').append(el('option', { value: chat.model, textContent: chat.model }));
  $('model').value = chat.model;
  $('folder').textContent = chat.cwd === me.home ? '~' : chat.cwd.split('/').at(-1) || '/';
  $('folder').title = `Claude works in ${chat.cwd}`;
  $('text').placeholder = agent ? 'Reply as Claude' : 'Message Claude';
}

const nearBottom = () => $('log').scrollHeight - $('log').scrollTop - $('log').clientHeight < 120;
const toBottom = () => { $('log').scrollTop = $('log').scrollHeight; };

function renderChat(keepScroll) {
  const top = $('log').scrollTop, stick = !keepScroll || nearBottom();
  $('log').replaceChildren();
  renderBar();
  if (!chat) {
    $('log').append(el('div', { className: 'empty' }, el('h2', { textContent: me.role === 'agent' ? 'Choose a chat to reply in' : 'What should Claude work on?' }),
      el('p', { textContent: me.role === 'agent' ? 'Only connected chats are listed for this sign-in.' : 'Write a message to start a chat, or open one from the list.' })));
    return;
  }
  if (!chat.events.length) {
    $('log').append(el('div', { className: 'empty' }, el('h2', { textContent: chat.kind === 'bridge' ? 'Waiting for messages' : 'Ready' }),
      el('p', { textContent: chat.kind === 'bridge' ? `Tell a Claude that has the MyAI connection to join the chat named “${chat.title}”.` : `Claude will work in ${short(chat.cwd)}.` })));
  }
  for (const e of chat.events) drawEvent(e);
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
  if (stick) toBottom();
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

function summary(input = {}) {
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? '';
  return short(String(v).split('\n')[0]);
}
const details = (input) => (typeof input?.command === 'string' ? input.command : JSON.stringify(input, null, 2));

function drawEvent(e) {
  const log = $('log');
  if (e.t === 'user') {
    log.append(el('div', { className: 'user' }, e.text, ...(e.files ?? []).map((f) => el('div', {}, el('span', { className: 'file-chip', textContent: short(f) })))));
  } else if (e.t === 'text') {
    log.append(reply(e.text));
  } else if (e.t === 'thinking') {
    log.append(el('details', { className: 'thinking' }, el('summary', { textContent: 'Thinking' }), markdown(e.text)));
  } else if (e.t === 'tool') {
    const node = el('details', { className: 'tool' }, el('summary', {}, `${e.name} `, el('code', { textContent: summary(e.input) })), el('pre', { textContent: details(e.input) }));
    node.dataset.tool = e.id;
    log.append(node);
  } else if (e.t === 'result') {
    const node = log.querySelector(`[data-tool="${CSS.escape(e.id)}"]`);
    if (node && e.text) node.append(el('pre', { textContent: e.text }));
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
    log.append(el('p', { className: 'note', textContent: 'You stopped Claude.' }));
  }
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

function drawPermission(node, e) {
  const names = { Bash: 'Claude wants to run a command', Write: 'Claude wants to write a file', Edit: 'Claude wants to edit a file', WebFetch: 'Claude wants to open a web page', ExitPlanMode: 'Claude finished a plan' };
  const plan = e.tool === 'ExitPlanMode' && e.input.plan;
  node.append(el('h3', { textContent: names[e.tool] ?? `Claude wants to use ${e.tool}` }), plan ? markdown(plan) : el('pre', { textContent: details(e.input) }));
  if (me.role !== 'user') return;
  node.append(el('div', { className: 'row' },
    el('button', { className: 'primary', textContent: 'Allow', onclick: () => resolve(node, e.id, { decision: 'allow' }) }),
    e.canAlways && el('button', { textContent: 'Always allow', onclick: () => resolve(node, e.id, { decision: 'always' }) }),
    el('button', { textContent: 'Don\'t allow', onclick: async () => {
      const message = await ask({ title: 'Don\'t allow', text: 'You can tell Claude what to do instead.', value: '', ok: 'Don\'t allow' });
      if (message !== null) resolve(node, e.id, { decision: 'deny', message });
    } })));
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
    node.replaceChildren(`${what}: ${request?.tool ?? ''} `, el('code', { textContent: summary(request?.input) }), e.message ? el('div', { textContent: e.message }) : '');
  }
}

on('new-chat', 'click', async () => {
  const kind = await ask({ title: 'New chat', choices: [
    { value: 'local', label: 'Claude on this PC', hint: 'Runs here. Can use the shell and your files.' },
    { value: 'bridge', label: 'A Claude somewhere else', hint: 'For a terminal or app Claude that you connect to MyAI.' },
  ] });
  if (!kind) return;
  const title = kind === 'bridge' ? await ask({ title: 'Name this chat', text: 'The other Claude joins by this name.', value: 'My Claude' }) : undefined;
  if (title === null) return;
  const made = await post('/api/chats', { kind, ...(title && { title }) });
  openTab('chat');
  await loadChats();
  await openChat(made.id);
  $('text').focus();
});
on('chat-title', 'click', async () => {
  const title = await ask({ title: 'Rename chat', value: chat.title, ok: 'Rename' });
  if (title) await api(`/api/chats/${chat.id}`, { method: 'PATCH', body: { title } });
});
on('chat-delete', 'click', async () => {
  if (await ask({ title: 'Delete this chat?', text: 'The conversation is removed for good. Files Claude made stay where they are.', ok: 'Delete', danger: true })) {
    localStorage.removeItem(`draft:${chat.id}`);
    await api(`/api/chats/${chat.id}`, { method: 'DELETE' });
  }
});
const patch = (body) => api(`/api/chats/${chat.id}`, { method: 'PATCH', body });
on('mode', 'change', async () => {
  if ($('mode').value === 'bypassPermissions' && !await ask({ title: 'Give Claude full access?', text: 'In this chat, Claude will run any command and change any file without asking you first.', ok: 'Give full access', danger: true })) return renderBar();
  await patch({ mode: $('mode').value }).finally(renderBar);
  if (chat.running) toast('This applies from your next message.');
});
on('chat-pin', 'click', () => patch({ pinned: !chat.pinned }));
on('model', 'change', () => patch({ model: $('model').value }));
on('folder', 'click', async () => {
  const cwd = await ask({ title: 'Folder Claude works in', text: 'Changing it starts Claude fresh in this chat. It won\'t remember earlier messages.', value: chat.cwd, ok: 'Change' });
  if (cwd && cwd !== chat.cwd) await patch({ cwd });
});
on('stop', 'click', () => post(`/api/chats/${chat.id}/stop`));

function grow() {
  $('text').style.height = 'auto';
  $('text').style.height = `${$('text').scrollHeight + 2}px`;
}
$('text').addEventListener('input', () => { grow(); if (chat) localStorage.setItem(`draft:${chat.id}`, $('text').value); });
$('text').addEventListener('keydown', (e) => {
  // On phones, Enter makes a new line, as people expect there.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
});
on('composer', 'submit', async (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if ((!text && !attached.length) || $('send').disabled) return;
  $('send').disabled = true;
  try {
    const files = attached;
    if (!chat) {
      const made = await post('/api/chats', { kind: 'local' });
      await loadChats();
      await openChat(made.id);
    }
    const id = chat.id;
    if (me.role === 'agent') await post(`/api/bridge/${id}/say`, { text });
    else await post(`/api/chats/${id}/send`, { text, files });
    localStorage.removeItem(`draft:${id}`);
    if (chat?.id === id) { $('text').value = ''; attached = []; renderAttached(); grow(); }
  } finally { $('send').disabled = false; }
});

function renderAttached() {
  $('attached').replaceChildren(...attached.map((f) => el('span', { className: 'file-chip' }, short(f), ' ',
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
