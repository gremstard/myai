import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';

const BIN = new URL('../bin/myai.js', import.meta.url).pathname.replaceAll('%20', ' ');
const root = mkdtempSync(join(os.tmpdir(), 'myai-test-'));
const home = join(root, 'home');
const USER = `user-${Math.random()}-pw`, AGENT = `agent-${Math.random()}-pw`;
let app, server, base, user, agent, turns = [];

// Stands in for the Agent SDK. The prompt decides what "Claude" does.
async function* fakeQuery({ prompt, options }) {
  const { value } = await prompt.next();
  const text = value.message.content;
  turns.push({ text, options });
  yield { type: 'system', subtype: 'init', session_id: 'session-1' };
  if (text === 'fail') throw new Error('Not logged in');
  if (text === 'signed out') {
    // What the real SDK sends when Claude has no login.
    const said = 'Not logged in · Please run /login';
    yield { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: said }] } };
    yield { type: 'result', subtype: 'success', is_error: true, result: said };
    throw new Error(`Claude Code returned an error result: ${said}`);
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
  yield { type: 'assistant', message: { content: [{ type: 'text', text: `echo ${text}` }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x' } }] } };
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
  app = createApp({ dataDir: join(root, 'data'), home, query: fakeQuery, secure: false });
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
  for (const path of ['/api/me', '/api/chats', '/api/files', '/api/events', '/api/system', '/api/terminals']) {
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
    ['GET', '/api/files'], ['GET', '/api/system'], ['GET', '/api/terminals'], ['POST', '/api/terminals', {}], ['POST', '/api/chats', {}],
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
  assert.equal(chat.title, 'hello');
  await say(id, 'again');
  await until(async () => turns.at(-1).text === 'again' && !(await events(id)).running);
  assert.equal(turns.at(-1).options.resume, 'session-1');
  assert.equal(turns.at(-1).options.permissionMode, 'default');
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

test('chats survive a restart', () => {
  const again = createApp({ dataDir: join(root, 'data'), home, query: fakeQuery, secure: false });
  assert.ok(again.store.list().some((c) => c.title === 'cli test'));
  again.close();
});
