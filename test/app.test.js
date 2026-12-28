import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Admin } from '../server/admin.js';
import { createApp } from '../server/app.js';

const BIN = new URL('../bin/myai.js', import.meta.url).pathname.replaceAll('%20', ' ');
const root = mkdtempSync(join(os.tmpdir(), 'myai-test-'));
const home = join(root, 'home');
const USER = `user-${Math.random()}-pw`, AGENT = `agent-${Math.random()}-pw`;
let app, server, base, user, agent, turns = [];

// Stands in for the Agent SDK. The prompt decides what "Claude" does.
// Like the real one, it stays open between messages.
async function* fakeQuery({ prompt, options }) {
  if (typeof prompt === 'string') {
    // The separate question that names a chat.
    if (prompt.includes('\nfail\n')) throw new Error('Not logged in');
    return yield { type: 'result', subtype: 'success', is_error: false, result: `"About ${prompt.split('\n')[1]}."` };
  }
  const given = prompt[Symbol.asyncIterator]();
  for (let x = await given.next(); !x.done; x = await given.next()) yield* fakeTurn(x.value, options, given);
}
async function* fakeTurn(value, options, given) {
  const text = value.message.content;
  yield { ...value, isReplay: true };
  turns.push({ text, options, uuid: value.uuid });
  yield { type: 'system', subtype: 'init', session_id: 'session-1' };
  if (text === 'fail') throw new Error('Not logged in');
  if (text === 'signed out') {
    // What the real SDK sends when Claude has no login.
    const said = 'Not logged in · Please run /login';
    yield { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: said }] } };
    yield { type: 'result', subtype: 'success', is_error: true, result: said };
    throw new Error(`Claude Code returned an error result: ${said}`);
  }
  if (text === 'long command') {
    // The real one reads a message sent meanwhile right after the command's result.
    yield { type: 'assistant', uuid: 'asked', message: { content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'sleep 9' } }] } };
    const { value: sent } = await given.next();
    assert.equal(sent.priority, 'next');
    yield { type: 'user', uuid: 'result-9', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: 'finished' }] } };
    yield { ...sent, isReplay: true };
    yield { type: 'assistant', uuid: 'said-both', message: { content: [{ type: 'text', text: `read ${sent.message.content}` }] } };
    return yield { type: 'result', subtype: 'success', is_error: false };
  }
  if (text === 'hang') await new Promise((_, no) => options.abortController.signal.addEventListener('abort', () => no(new Error('aborted'))));
  if (text === 'permission' || text === 'question') {
    const signal = options.abortController.signal;
    const answer = text === 'permission'
      ? await options.canUseTool('Bash', { command: 'ls' }, { signal, suggestions: [{ type: 'x' }] })
      : await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] }, { signal });
    yield { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(answer) }] } };
  }
  yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'par' } } };
  yield { type: 'assistant', uuid: `said-${text}`, message: { content: [{ type: 'text', text: `echo ${text}` }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x' } }] } };
  yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'data' }] } };
  yield { type: 'result', subtype: 'success', is_error: false };
}

async function call(cookie, method, path, body, headers = {}) {
  const res = await fetch(base + path, { method, headers: { ...(cookie && { Cookie: cookie }), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}
const signIn = async (password) => (await call(null, 'POST', '/api/login', { password })).headers.get('set-cookie').split(';')[0];
async function until(check) {
  for (let i = 0; i < 200; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => { setTimeout(r, 15); });
  }
  throw new Error('Timed out');
}
const events = async (id) => (await call(user, 'GET', `/api/chats/${id}`)).body;
const newChat = async (body = {}) => (await call(user, 'POST', '/api/chats', body)).body.id;
const say = (id, text) => call(user, 'POST', `/api/chats/${id}/send`, { text });
const env = { ...process.env, MYAI_CLIENT: join(root, 'client.json') };
const cli = (...args) => new Promise((resolve) => { execFile(process.execPath, [BIN, ...args], { env }, (err, out, errOut) => resolve({ code: err?.code ?? 0, out: out.trim(), err: errOut })); });

before(async () => {
  // Stands in for sudo: checks the password, then runs the command as this user.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'sudo'), `#!/bin/sh\n[ "$1 $2 $3" = "-k -S --" ] || exit 9\nshift 3\nIFS= read -r pw\n[ "$pw" = "pc's \\$pass word" ] || { echo "Sorry, try again." >&2; exit 1; }\nexec "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'timeout'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  app = createApp({ dataDir: join(root, 'data'), home, query: fakeQuery, secure: false, admin: new Admin({ app: join(root, 'opt'), state: join(root, 'state') }), capture: async () => Buffer.from('a picture') });
  await app.auth.setPassword('user', USER);
  await app.auth.setPassword('agent', AGENT);
  server = http.createServer(app.handler);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
  user = await signIn(USER);
  agent = await signIn(AGENT);
  writeFileSync(env.MYAI_CLIENT, JSON.stringify({ url: base, token: agent.split('=')[1] }));
});
after(() => { app.close(); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });

test('nothing works without signing in', async () => {
  for (const path of ['/api/me', '/api/chats', '/api/files', '/api/events', '/api/system', '/api/terminals', '/api/projects', '/api/sites', '/api/changes']) {
    assert.equal((await call(null, 'GET', path)).status, 401, path);
  }
  const forged = `myai=user.${Date.now() + 1e9}.${'a'.repeat(43)}`;
  assert.equal((await call(forged, 'GET', '/api/me')).status, 401);
  // An agent token can't be relabelled as a user token.
  assert.equal((await call(agent.replace('agent.', 'user.'), 'GET', '/api/me')).status, 401);
});

test('the Claude sign-in only reaches connected chats', async () => {
  const local = await newChat();
  for (const [method, path, body] of [
    ['GET', '/api/files'], ['GET', '/api/system'], ['GET', '/api/terminals'], ['GET', '/api/projects'], ['GET', '/api/changes'], ['POST', '/api/sites', { port: 3000 }], ['POST', `/api/chats/${local}/rewind`, { seq: 1 }], ['POST', '/api/terminals', {}], ['POST', '/api/chats', {}],
    ['POST', '/api/files/write', { path: '~/x', text: '' }], ['POST', `/api/chats/${local}/send`, { text: 'hi' }], ['PATCH', `/api/chats/${local}`, { mode: 'bypassPermissions' }],
  ]) assert.equal((await call(agent, method, path, body)).status, 403, path);
  assert.equal((await call(agent, 'GET', `/api/chats/${local}`)).status, 404);
  assert.equal((await call(agent, 'POST', `/api/bridge/${local}/say`, { text: 'x' })).status, 404);
  assert.ok(!(await call(agent, 'GET', '/api/chats')).body.some((c) => c.id === local));
});

test('requests from other sites are blocked', async () => {
  assert.equal((await call(user, 'POST', '/api/chats', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(user, 'POST', '/api/chats', {}, { Origin: 'null' })).status, 403);
  assert.equal((await call(user, 'POST', '/api/chats', {}, { Origin: base })).status, 200);
});

test('wrong passwords get slowed down, and a new password ends old sign-ins', async () => {
  const other = createApp({ dataDir: join(root, 'data2'), home, query: fakeQuery, secure: false });
  await other.auth.setPassword('user', USER);
  await assert.rejects(other.auth.setPassword('agent', USER), /different/);
  await assert.rejects(other.auth.setPassword('agent', 'short'), /at least/);
  for (let i = 0; i < 5; i += 1) other.auth.recordFailure('ip', 1000);
  assert.equal(other.auth.retryAfter('ip', 1000), 5);
  assert.equal(other.auth.retryAfter('else', 1000), 0);
  const { token } = other.auth.issue('user');
  assert.equal(other.auth.verify(token), 'user');
  await other.auth.setPassword('user', 'a brand new one');
  assert.equal(other.auth.verify(token), null);
  other.close();
});

test('a chat turn is saved and the session continues', async () => {
  const id = await newChat();
  await say(id, 'hello');
  const chat = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.deepEqual(chat.events.map((e) => e.t), ['user', 'text', 'tool', 'result']);
  assert.equal((await until(async () => { const c = await events(id); return c.title !== 'hello' && c; })).title, 'About hello');
  await say(id, 'again');
  await until(async () => turns.at(-1).text === 'again' && !(await events(id)).running);
  assert.equal(turns.at(-1).options, turns.at(-2).options, 'the session stays open');
  assert.equal(turns.at(-1).options.permissionMode, 'auto');
});

test('a name you choose stays, and a failed naming keeps the first line', async () => {
  const named = await newChat({ title: 'Mine' });
  await say(named, 'hello');
  const failed = await newChat();
  await say(failed, 'fail');
  await until(async () => !(await events(named)).running && !(await events(failed)).running);
  assert.equal((await events(named)).title, 'Mine');
  assert.equal((await events(failed)).title, 'fail');
});

// Calls one of the tools MyAI gives Claude, the way Claude Code would.
const useTool = (options, name, input) => options.mcpServers.myai.instance._registeredTools[name].handler(input, {});
const PC = 'pc\'s $pass word';

test('an administrator command runs only with the right password, which is never kept', async () => {
  const id = await newChat({ mode: 'bypassPermissions' });
  await say(id, 'permission');
  const first = await until(async () => { const c = await events(id); return c.open.length && c; });
  const { options } = turns.findLast((t) => t.text === 'permission');
  const mark = join(root, 'ran');
  const result = useTool(options, 'run_as_admin', { command: `cat; echo "a  b" >> '${mark}'; echo oops >&2; exit 3`, reason: 'test' });
  const card = await until(async () => (await events(id)).events.find((e) => e.t === 'perm' && e.tool === 'mcp__myai__run_as_admin'));
  const reply = (body) => call(user, 'POST', `/api/chats/${id}/resolve`, { id: card.id, decision: 'allow', ...body });
  assert.equal((await call(agent, 'POST', `/api/chats/${id}/resolve`, { id: card.id, decision: 'allow', password: PC })).status, 403);
  for (const password of [undefined, '', 'wrong', `${PC}\nx`]) assert.equal((await reply({ password })).status, 400);
  assert.ok((await events(id)).open.includes(card.id), 'a wrong password leaves it open');
  assert.ok(!existsSync(mark));
  assert.equal((await reply({ password: PC })).status, 200);
  // "cat" finds nothing to read, so the password can't end up in the output.
  assert.deepEqual(await result, { isError: true, content: [{ type: 'text', text: 'oops\nIt ended with code 3.' }] });
  assert.equal(readFileSync(mark, 'utf8'), 'a  b\n');
  assert.ok(!JSON.stringify(await events(id)).includes('$pass'));

  const refused = useTool(options, 'run_as_admin', { command: 'true', reason: 'test' });
  const second = await until(async () => (await events(id)).open.find((x) => x !== first.open[0]));
  await call(user, 'POST', `/api/chats/${id}/resolve`, { id: second, decision: 'deny', message: 'not now' });
  assert.equal((await refused).content[0].text, 'not now');
  assert.match((await useTool(options, 'run_as_admin', { command: 'echo a\u202eb', reason: 'x' })).content[0].text, /invisible/);
  await call(user, 'POST', `/api/chats/${id}/stop`);
});

test('a picture of the screen needs a yes, unless you gave full access', async () => {
  const id = await newChat();
  await say(id, 'hang');
  const { options } = await until(() => turns.at(-1).text === 'hang' && turns.at(-1));
  const look = () => useTool(options, 'see_screen', {});
  const answer = async (decision) => { const [open] = await until(async () => { const c = await events(id); return c.open.length && c.open; }); await call(user, 'POST', `/api/chats/${id}/resolve`, { id: open, decision }); };
  const no = look();
  await answer('deny');
  assert.equal((await no).isError, true);
  const yes = look();
  await answer('always');
  assert.equal(Buffer.from((await yes).content[0].data, 'base64').toString(), 'a picture');
  assert.equal((await look()).content[0].type, 'image', 'allowed for the rest of the chat');
  await call(user, 'POST', `/api/chats/${id}/stop`);
});

test('a message is read when the command finishes, and the waiting ones follow it', async () => {
  const id = await newChat();
  await say(id, 'long command');
  await until(async () => (await events(id)).events.some((e) => e.t === 'tool'));
  await say(id, 'later');
  await call(user, 'POST', `/api/chats/${id}/send`, { text: 'now', now: true });
  const done = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.deepEqual(done.events.filter((e) => ['user', 'text', 'result', 'stopped', 'error'].includes(e.t)).map((e) => e.text),
    ['long command', 'finished', 'now', 'read now', 'later', 'echo later', 'data']);
  assert.equal(done.events.find((e) => e.text === 'now').after, 'result-9');
  assert.deepEqual(done.events.map((e) => e.seq), done.events.map((e) => e.seq).toSorted((a, b) => a - b));
  assert.deepEqual(done.waiting, []);
});

test('a message instead of an answer declines the question, and is read next', async () => {
  const id = await newChat();
  await say(id, 'permission');
  await until(async () => (await events(id)).open.length);
  await call(user, 'POST', `/api/chats/${id}/send`, { text: 'instead', now: true });
  const done = await until(async () => { const c = await events(id); return !c.running && c; });
  const said = done.events.filter((e) => e.t === 'text').map((e) => e.text);
  assert.match(said[0], /sent a message instead/);
  assert.equal(said.at(-1), 'echo instead');
  assert.deepEqual(done.open, []);
  assert.deepEqual(done.waiting, []);
});

test('updates are listed, and starting one needs the password', async () => {
  assert.equal((await call(user, 'GET', '/api/update')).status, 409);
  const git = (cwd, ...args) => new Promise((ok, no) => { execFile('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], (err, out) => (err ? no(err) : ok(out.trim()))); });
  const from = join(root, 'from'), copy = join(root, 'copy');
  mkdirSync(from);
  await git(from, 'init', '-q', '-b', 'main');
  await git(from, 'commit', '-q', '--allow-empty', '-m', 'one');
  await git(root, 'clone', '-q', from, copy);
  mkdirSync(join(root, 'opt'));
  writeFileSync(join(root, 'opt/SOURCE'), copy);
  writeFileSync(join(root, 'opt/VERSION'), await git(copy, 'rev-parse', 'HEAD'));
  assert.deepEqual((await call(user, 'GET', '/api/update')).body.changes, []);
  await git(from, 'commit', '-q', '--allow-empty', '-m', 'two');
  assert.deepEqual((await call(user, 'GET', '/api/update')).body.changes, ['two']);
  assert.equal((await call(user, 'POST', '/api/update', { password: 'wrong' })).status, 400);
  assert.equal((await call(agent, 'POST', '/api/update', { password: PC })).status, 403);
  assert.equal((await call(user, 'GET', '/api/update/progress')).body.state, 'none');
});

test('a waiting message can be taken back', async () => {
  const id = await newChat();
  await say(id, 'permission');
  const first = await until(async () => { const c = await events(id); return c.open.length && c; });
  await say(id, 'taken back');
  await say(id, 'still sent');
  const { waiting, events: log } = await events(id);
  assert.equal(waiting.length, 2);
  const uuid = log.find((e) => e.text === 'taken back').uuid;
  assert.equal(uuid, waiting[0]);
  assert.equal((await call(agent, 'POST', `/api/chats/${id}/unsend`, { uuid })).status, 403);
  assert.equal((await call(user, 'POST', `/api/chats/${id}/unsend`, { uuid })).body.text, 'taken back');
  assert.equal((await call(user, 'POST', `/api/chats/${id}/unsend`, { uuid })).status, 409);
  await call(user, 'POST', `/api/chats/${id}/resolve`, { id: first.open[0], decision: 'allow' });
  const done = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.deepEqual(done.waiting, []);
  assert.deepEqual(done.events.filter((e) => e.t === 'user').map((e) => e.text), ['permission', 'still sent']);
  assert.ok(turns.some((t) => t.text === 'still sent') && !turns.some((t) => t.text === 'taken back'));
});

test('permission requests and questions wait for an answer', async () => {
  const id = await newChat();
  await say(id, 'permission');
  let chat = await until(async () => { const c = await events(id); return c.open.length && c; });
  await call(user, 'POST', `/api/chats/${id}/resolve`, { id: chat.open[0], decision: 'always' });
  chat = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.deepEqual(JSON.parse(chat.events.find((e) => e.t === 'text').text), { behavior: 'allow', updatedInput: { command: 'ls' }, updatedPermissions: [{ type: 'x' }] });

  const second = await newChat();
  await say(second, 'question');
  chat = await until(async () => { const c = await events(second); return c.open.length && c; });
  const reply = { id: chat.open[0], decision: 'allow', answers: { 'Which?': 'B' } };
  assert.equal((await call(user, 'POST', `/api/chats/${second}/resolve`, reply)).status, 200);
  assert.equal((await call(user, 'POST', `/api/chats/${second}/resolve`, reply)).status, 409);
  chat = await until(async () => { const c = await events(second); return !c.running && c; });
  assert.equal(JSON.parse(chat.events.find((e) => e.t === 'text').text).updatedInput.answers['Which?'], 'B');
});

test('errors show up, and stop works', async () => {
  const id = await newChat();
  await say(id, 'fail');
  let chat = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.equal(chat.events.at(-1).text, 'Not logged in');
  await say(id, 'signed out');
  chat = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.deepEqual(chat.events.slice(-2).map((e) => e.t), ['user', 'error'], 'one message, not three');
  await say(id, 'hang');
  await say(id, 'queued, must not run');
  await call(user, 'POST', `/api/chats/${id}/stop`, {});
  chat = await until(async () => { const c = await events(id); return !c.running && c; });
  assert.equal(chat.events.at(-1).t, 'stopped');
  assert.ok(!turns.some((t) => t.text.startsWith('queued')));
});

test('files: edit, conflict, upload, trash', async () => {
  const path = join(home, 'note.txt');
  const made = (await call(user, 'POST', '/api/files/write', { path, text: 'one' })).body;
  assert.equal((await call(user, 'POST', '/api/files/write', { path, text: 'x' })).status, 409);
  assert.equal((await call(user, 'POST', '/api/files/write', { path, text: 'two', mtime: made.mtime - 5 })).status, 409);
  assert.equal((await call(user, 'POST', '/api/files/write', { path, text: 'two', mtime: made.mtime })).status, 200);
  assert.equal((await call(user, 'GET', '/api/files/read?path=~/note.txt')).body.text, 'two');

  const put = (name) => fetch(`${base}/api/files/upload?name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { Cookie: user }, body: 'payload' });
  const first = await (await put('a.bin')).json(), second = await (await put('a.bin')).json();
  assert.match(second.path, /a \(2\)\.bin$/);
  assert.equal(readFileSync(first.path, 'utf8'), 'payload');
  assert.equal((await put('../escape')).status, 400);
  const got = await fetch(`${base}/api/files/download?path=${encodeURIComponent(first.path)}`, { headers: { Cookie: user } });
  assert.match(got.headers.get('content-disposition'), /^attachment/);

  assert.equal((await call(user, 'POST', '/api/files/trash', { path })).status, 200);
  assert.ok(!existsSync(path));
  assert.equal(readFileSync(join(home, '.local/share/Trash/files/note.txt'), 'utf8'), 'two');
  for (const bad of ['/', '~', '~/.local']) assert.equal((await call(user, 'POST', '/api/files/trash', { path: bad })).status, 400, bad);
  assert.equal((await call(user, 'GET', '/api/files?path=~/missing')).status, 404);
});

test('a terminal runs commands', async () => {
  const { id } = (await call(user, 'POST', '/api/terminals', {})).body;
  await call(user, 'POST', `/api/terminals/${id}/input`, { data: 'echo $((6*7))x\r' });
  await until(async () => (await call(user, 'GET', `/api/terminals/${id}`)).body.buffer.includes('42x'));
  await call(user, 'DELETE', `/api/terminals/${id}`);
  await until(async () => (await call(user, 'GET', `/api/terminals/${id}`)).status === 404);
});

test('command line: send, wait and ask', async () => {
  env.MYAI_CHAT = 'cli test';
  assert.equal((await cli('send', 'hi from', 'terminal')).code, 0);
  const { id } = (await call(user, 'GET', '/api/chats')).body.find((c) => c.title === 'cli test');
  assert.equal((await events(id)).events[0].text, 'hi from terminal');

  await say(id, 'sent while away');
  assert.equal((await cli('wait', '5')).out, 'sent while away');
  assert.equal((await cli('wait', '0')).code, 2, 'already read, so nothing is left');

  const asking = cli('ask', 'Tea?', 'Yes', 'No');
  const chat = await until(async () => { const c = await events(id); return c.open.length && c; });
  await call(user, 'POST', `/api/chats/${id}/resolve`, { id: chat.open[0], decision: 'allow', answers: { 'Tea?': 'Yes' } });
  assert.equal((await asking).out, 'Tea?\n→ Yes');
});

test('MCP: a Claude can hold a conversation', async () => {
  const proc = spawn(process.execPath, [BIN, 'mcp'], { env: { ...env, MYAI_CHAT: 'mcp test' } });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let n = 0;
  const rpc = async (method, params) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n += 1, method, params })}\n`);
    return JSON.parse((await lines.next()).value).result;
  };
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).serverInfo.name, 'myai');
  assert.equal((await rpc('tools/list')).tools.length, 3);
  await rpc('tools/call', { name: 'send_message', arguments: { text: 'connected' } });
  const { id } = (await call(user, 'GET', '/api/chats')).body.find((c) => c.title === 'mcp test');
  const waiting = rpc('tools/call', { name: 'wait_for_message', arguments: { timeout_seconds: 20 } });
  await until(async () => (await events(id)).online);
  await say(id, 'do the thing');
  assert.equal((await waiting).content[0].text, 'do the thing');
  assert.match((await rpc('tools/call', { name: 'wait_for_message', arguments: { timeout_seconds: 0 } })).content[0].text, /No message yet/);
  proc.stdin.end();
});

test('going back to an earlier message', async () => {
  const id = await newChat();
  for (const text of ['first', 'second', 'third']) {
    await say(id, text);
    await until(async () => { const c = await events(id); return !c.running && c.events.some((e) => e.text === `echo ${text}`); });
  }
  const before = await events(id), second = before.events.find((e) => e.text === 'second');
  const back = await call(user, 'POST', `/api/chats/${id}/rewind`, { seq: second.seq });
  assert.equal(back.body.text, 'second');
  assert.ok(!(await events(id)).events.some((e) => e.text === 'second' || e.text === 'third'));
  await say(id, 'instead');
  const chat = await until(async () => { const c = await events(id); return !c.running && c.events.some((e) => e.text === 'echo instead') && c; });
  assert.equal(turns.at(-1).options.resume, 'session-1');
  assert.equal(turns.at(-1).options.resumeSessionAt, 'said-first');
  assert.ok(chat.events.at(-1).seq > before.events.at(-1).seq, 'numbers are not reused');
  // The very first message starts over completely.
  await call(user, 'POST', `/api/chats/${id}/rewind`, { seq: chat.events[0].seq });
  await say(id, 'fresh');
  await until(() => turns.at(-1).text === 'fresh');
  assert.equal(turns.at(-1).options.resume, undefined);
});

test('projects: from scratch, changes, comments, commit, undo', async () => {
  const { path } = (await call(user, 'POST', '/api/projects', { name: 'shop' })).body;
  assert.equal((await call(user, 'POST', '/api/projects', { name: 'shop' })).status, 409);
  for (const name of ['../x', '.git', '-rf', '']) assert.equal((await call(user, 'POST', '/api/projects', { name })).status, 400, name);
  for (const url of ['ext::sh -c id', '--upload-pack=id', 'file:///etc', '/etc']) assert.equal((await call(user, 'POST', '/api/projects', { url })).status, 400, url);
  assert.ok((await call(user, 'GET', '/api/projects')).body.some((p) => p.path === path && p.git));
  const cwd = encodeURIComponent(path), changes = async () => (await call(user, 'GET', `/api/changes?cwd=${cwd}`)).body;
  writeFileSync(join(path, 'a b.txt'), 'one\ntwo\n');
  assert.deepEqual((await changes()).files.map((f) => [f.path, f.state]), [['a b.txt', 'new']]);
  assert.equal((await call(user, 'POST', '/api/changes/commit', { cwd: path, message: 'start' })).status, 200);
  assert.deepEqual((await changes()).files, []);
  writeFileSync(join(path, 'a b.txt'), 'one\n2\n');
  writeFileSync(join(path, 'new.js'), 'x\n');
  const now = await changes();
  assert.match(now.files[0].diff, /-two\n\+2/);
  assert.equal((await call(user, 'POST', '/api/changes/undo', { cwd: path, path: '../../x' })).status, 404);
  for (const f of now.files) assert.equal((await call(user, 'POST', '/api/changes/undo', { cwd: path, path: f.path })).status, 200);
  assert.equal(readFileSync(join(path, 'a b.txt'), 'utf8'), 'one\ntwo\n');
  assert.ok(existsSync(join(home, '.local/share/Trash/files/new.js')), 'new files go to the trash');
  assert.deepEqual((await call(user, 'GET', `/api/find?cwd=${cwd}&q=a%20b`)).body, ['a b.txt']);
  assert.equal((await call(user, 'GET', `/api/changes?cwd=${encodeURIComponent(home)}`)).body.repo, false);
  const seen = (await call(user, 'POST', '/api/files/check', { cwd: path, names: ['a b.txt', 'nope.txt', path, '\0'] })).body;
  assert.deepEqual(Object.keys(seen).sort(), ['a b.txt', path].sort());
});

test('pictures and video open in the browser, sealed', async () => {
  writeFileSync(join(home, 'x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(home, 'v.mp4'), '0123456789');
  const svg = await fetch(`${base}/api/files/download?inline&path=~/x.svg`, { headers: { Cookie: user } });
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  assert.match(svg.headers.get('content-security-policy'), /^sandbox;/);
  const part = await fetch(`${base}/api/files/download?inline&path=~/v.mp4`, { headers: { Cookie: user, Range: 'bytes=2-4' } });
  assert.deepEqual([part.status, await part.text(), part.headers.get('content-range')], [206, '234', 'bytes 2-4/10']);
});

test('sites are shown on their own port, without the sign-in', async () => {
  const seen = [];
  const dev = http.createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === '/go') return res.writeHead(302, { Location: `http://localhost:${dev.address().port}/there` }).end();
    res.writeHead(200, { 'X-Frame-Options': 'DENY', 'Set-Cookie': ['myai=stolen; Path=/', 'theme=dark'] }).end('dev site');
  });
  dev.on('upgrade', (req, socket) => { seen.push(req.headers); socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n'); socket.pipe(socket); });
  await new Promise((r) => { dev.listen(0, '127.0.0.1', r); });
  const { port } = dev.address();
  const { gate } = (await call(user, 'POST', '/api/sites', { port })).body, at = `http://127.0.0.1:${gate}`;
  assert.equal((await fetch(at)).status, 401);
  assert.equal((await fetch(at, { headers: { Cookie: agent } })).status, 401);
  assert.equal((await fetch(at, { headers: { Cookie: user, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const page = await fetch(at, { headers: { Cookie: `${user}; theme=light`, Origin: at } });
  assert.equal(await page.text(), 'dev site');
  assert.equal(page.headers.get('x-frame-options'), null);
  assert.deepEqual(page.headers.getSetCookie(), ['theme=dark']);
  assert.deepEqual([seen[1].cookie, seen[1].host, seen[1].origin], ['theme=light', `localhost:${port}`, `http://localhost:${port}`]);
  assert.equal((await fetch(`${at}/go`, { headers: { Cookie: user }, redirect: 'manual' })).headers.get('location'), '/there');

  // Live reload uses a WebSocket.
  const dial = (headers) => new Promise((resolve) => {
    const req = http.request(at, { headers: { Connection: 'Upgrade', Upgrade: 'test', ...headers } });
    req.on('upgrade', (res, socket) => { socket.on('data', (d) => { resolve(String(d)); socket.destroy(); }); socket.write('ping'); });
    req.on('response', (res) => resolve(res.statusCode));
    req.end();
  });
  assert.equal(await dial({ Cookie: user, Origin: at }), 'ping');
  assert.equal(await dial({ Cookie: user, Origin: 'https://evil.example' }), 403);
  assert.equal(await dial({ Origin: at }), 403);
  // A site can't be used to reach MyAI itself, or its own port again.
  assert.equal((await call(user, 'POST', '/api/sites', { port: gate })).status, 400);
  assert.equal((await call(user, 'POST', '/api/sites', { port: 80 })).status, 400);
  assert.equal((await call(user, 'GET', '/api/chats', undefined, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  dev.closeAllConnections(); dev.close();
  assert.equal((await fetch(at, { headers: { Cookie: user } })).status, 502);

  // A folder of plain files.
  const web = join(home, 'myai-workspace/web');
  mkdirSync(join(web, 'css'), { recursive: true });
  for (const [name, text] of [['index.html', '<h1>hi</h1>'], ['css/a.css', 'a{}'], ['.env', 'secret']]) writeFileSync(join(web, name), text);
  writeFileSync(join(home, 'outside.txt'), 'secret');
  symlinkSync(join(home, 'outside.txt'), join(web, 'link.txt'));
  const still = (await call(user, 'POST', '/api/sites', { path: join(web, 'index.html') })).body;
  const get = async (path) => { const r = await fetch(`http://127.0.0.1:${still.gate}${path}`, { headers: { Cookie: user } }); return [r.status, await r.text()]; };
  assert.deepEqual(await get(still.path), [200, '<h1>hi</h1>']);
  assert.deepEqual(await get('/css/a.css'), [200, 'a{}']);
  for (const bad of ['/.env', '/link.txt', '/%2e%2e%2foutside.txt', '/..%2foutside.txt']) assert.equal((await get(bad))[0], 404, bad);
});

test('the page is compressed, and not sent again when nothing changed', async () => {
  const get = (path, headers) => new Promise((ok, no) => {
    http.get(base + path, { headers }, (res) => { const parts = []; res.on('data', (d) => parts.push(d)).on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) })); }).on('error', no);
  });
  const real = readFileSync(new URL('../public/app.js', import.meta.url));
  const plain = await get('/app.js', {}), small = await get('/app.js', { 'Accept-Encoding': 'gzip, br' });
  assert.ok(plain.body.equals(real) && !plain.headers['content-encoding']);
  assert.ok(small.body.length < real.length / 2 && gunzipSync(small.body).equals(real));
  const again = await get('/app.js', { 'If-None-Match': small.headers.etag, 'Accept-Encoding': 'gzip' });
  assert.deepEqual([again.status, again.body.length], [304, 0]);
  assert.equal((await get('/app.js', { 'If-None-Match': 'W/"old"' })).status, 200);
  assert.match((await get('/', {})).headers['content-security-policy'], /frame-src 'self' http/);
});

test('chats survive a restart', () => {
  const again = createApp({ dataDir: join(root, 'data'), home, query: fakeQuery, secure: false });
  assert.ok(again.store.list().some((c) => c.title === 'cli test'));
  again.close();
});
