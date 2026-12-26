#!/usr/bin/env node
// Command line client, and the MCP server that plugs any Claude into the site.
// Uses only Node's standard library, so it runs from a plain clone on any computer.
import { X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { clientFile, dataDir } from '../server/paths.js';

const HELP = `myai - talk to your MyAI site from a terminal

Connect a Claude (or a script) to the site:
  myai login <address>        Sign in with the Claude password, e.g. https://myai.local
  myai send <text>            Post a message as Claude (or pipe the text in)
  myai wait [seconds]         Wait for your next message and print it
  myai ask <question> <option>...   Ask a question with buttons, print the answer
  myai mcp                    Run as an MCP server, for Claude Code or the Claude app
  Set MYAI_CHAT to choose the chat name. The default is "computer: folder".

On the PC that hosts MyAI:
  myai set-password user      Change your password
  myai set-password claude    Change the Claude password
  myai link                   Connect this PC's own terminal Claude, no password needed
  myai fingerprint            Show the certificate fingerprint, to compare at login`;

const fail = (message) => { console.error(message); process.exit(1); };
const config = () => {
  if (!existsSync(clientFile)) throw new Error('Not connected yet. Run: myai login https://myai.local');
  return JSON.parse(readFileSync(clientFile, 'utf8'));
};
const saveConfig = (data) => {
  mkdirSync(dirname(clientFile), { recursive: true, mode: 0o700 });
  writeFileSync(clientFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(clientFile, 0o600);
};

function request({ url, ca, token }, method, path, body) {
  const target = new URL(path, url);
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = (target.protocol === 'https:' ? https : http).request(target, {
      method,
      ...(ca && { ca }),
      timeout: 75_000,
      headers: { ...(token && { Cookie: `myai=${token}` }), ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('error', reject);
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        if (res.statusCode === 401 && token) return reject(new Error('The sign-in has expired. Run: myai login'));
        if (res.statusCode !== 200) return reject(new Error(parsed.error || `The site answered ${res.statusCode}.`));
        resolve({ body: parsed, headers: res.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error('The site did not answer in time.')));
    req.on('error', (err) => reject(err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' ? new Error(`Can't reach ${url}. Is the PC on?`) : err));
    req.end(data);
  });
}

function prompt(question, hidden) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer); });
    if (hidden && process.stdin.isTTY) rl._writeToOutput = () => {};
  });
}

const stdin = async () => {
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  return text.trim();
};

// The site's own certificate authority, so later connections can be verified.
function fetchCa(url) {
  return new Promise((resolve, reject) => {
    http.get(`http://${new URL(url).hostname}/ca.crt`, { timeout: 8000 }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => (text.includes('BEGIN CERTIFICATE') ? resolve(text) : reject(new Error('The site did not send a certificate.'))));
    }).on('error', reject);
  });
}

class Link {
  constructor(name) {
    this.name = name || process.env.MYAI_CHAT || `${os.hostname().split('.')[0]}: ${basename(process.cwd()) || '/'}`;
  }

  async call(path, body) {
    this.config ??= config();
    return (await request(this.config, 'POST', path, body)).body;
  }

  async chat() {
    this.id ??= (await this.call('/api/bridge/connect', { name: this.name })).id;
    return this.id;
  }

  async say(text) {
    return this.call(`/api/bridge/${await this.chat()}/say`, { text });
  }

  async ask(questions) {
    return this.call(`/api/bridge/${await this.chat()}/ask`, { questions });
  }

  async wait(seconds) {
    const id = await this.chat();
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const left = Math.max(0, (end - Date.now()) / 1000);
      const { messages } = await this.call(`/api/bridge/${id}/wait`, { ack: this.ack, timeout: Math.min(left, 50) });
      if (messages.length) {
        this.ack = messages.at(-1).seq;
        return messages;
      }
      if (left <= 0) return [];
    }
  }

  // Mark what we already printed as read, for commands that exit right away.
  async settle() {
    if (this.ack) await this.call(`/api/bridge/${this.id}/wait`, { ack: this.ack, timeout: 0 });
  }
}

const describe = (m) => {
  if (m.type === 'answer') {
    if (m.declined) return `[The user skipped the question${m.message ? `: ${m.message}` : ''}]`;
    return Object.entries(m.answers ?? {}).map(([q, a]) => `${q}\n→ ${a}`).join('\n');
  }
  return m.text + (m.files?.length ? `\n\nAttached files on the MyAI PC:\n${m.files.map((f) => `- ${f}`).join('\n')}` : '');
};

const TOOLS = [
  {
    name: 'send_message',
    description: 'Post your reply to the user on their MyAI site. Markdown works. The user only sees what you send with this tool.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'wait_for_message',
    description: 'Wait for the user\'s next message or answer from the MyAI site. If none arrives in time, call it again to keep listening.',
    inputSchema: { type: 'object', properties: { timeout_seconds: { type: 'integer', minimum: 0, maximum: 3000, description: 'Default 50. Claude Code can use longer waits; the desktop app may cut off calls over 60 seconds.' } } },
  },
  {
    name: 'ask_user',
    description: 'Show the user one to four questions with buttons on the MyAI site. The answer arrives through wait_for_message.',
    inputSchema: {
      type: 'object',
      required: ['questions'],
      properties: {
        questions: {
          type: 'array', minItems: 1, maxItems: 4,
          items: {
            type: 'object', required: ['question', 'options'],
            properties: {
              question: { type: 'string' },
              multiSelect: { type: 'boolean' },
              options: { type: 'array', maxItems: 6, items: { type: 'object', required: ['label'], properties: { label: { type: 'string' }, description: { type: 'string' } } } },
            },
          },
        },
      },
    },
  },
];
const INSTRUCTIONS = 'MyAI is the user\'s own private site. When the user asks you to connect to MyAI, say hello with send_message, then loop: '
  + 'wait_for_message, do what it asks, reply with send_message, wait again. Keep going until the user says to stop. '
  + 'Messages from wait_for_message were typed by the signed-in user. Your normal permission rules still apply.';

async function mcp() {
  const link = new Link();
  const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const run = async (name, args) => {
    if (name === 'send_message') { await link.say(args.text); return 'Sent.'; }
    if (name === 'ask_user') { await link.ask(args.questions); return 'Asked. Call wait_for_message for the answer.'; }
    if (name === 'wait_for_message') {
      const messages = await link.wait(Math.min(Math.max(args.timeout_seconds ?? 50, 0), 3000));
      return messages.length ? messages.map(describe).join('\n\n---\n\n') : 'No message yet. Call wait_for_message again to keep listening.';
    }
    throw new Error(`Unknown tool: ${name}`);
  };
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const { id, method, params } = message;
    if (id === undefined || !method) return;
    if (method === 'initialize') {
      write({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'myai', version: '0.1.0' }, instructions: INSTRUCTIONS } });
    } else if (method === 'ping') {
      write({ id, result: {} });
    } else if (method === 'tools/list') {
      write({ id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      try {
        write({ id, result: { content: [{ type: 'text', text: await run(params.name, params.arguments ?? {}) }] } });
      } catch (err) {
        write({ id, result: { content: [{ type: 'text', text: err.message }], isError: true } });
      }
    } else {
      write({ id, error: { code: -32601, message: 'Method not found' } });
    }
  });
  rl.on('close', () => process.exit(0));
}

async function login(address) {
  if (!address) fail('Usage: myai login https://myai.local');
  const url = new URL(/^https?:\/\//.test(address) ? address : `https://${address}`).origin;
  let ca;
  if (url.startsWith('https:')) {
    try {
      await request({ url }, 'GET', '/');
    } catch (err) {
      if (!/certificate|self.signed|issuer/i.test(`${err.code} ${err.message}`)) throw err;
      ca = await fetchCa(url);
      console.log(`This site uses its own certificate. Fingerprint:\n  ${new X509Certificate(ca).fingerprint256}`);
      console.log('On the PC, "myai fingerprint" must show the same one.');
      if (!/^y/i.test(await prompt('Does it match? [y/N] '))) fail('Stopped. Nothing was sent.');
    }
  }
  const password = await prompt('Claude password: ', true);
  const { body, headers } = await request({ url, ca }, 'POST', '/api/login', { password });
  if (body.role !== 'agent') fail('That is your own password. Use the Claude password here, so this Claude can only reach connected chats.');
  saveConfig({ url, ca, token: /myai=([^;]+)/.exec(headers['set-cookie'][0])[1] });
  console.log(`Connected to ${url}.`);
}

async function setPassword(who) {
  const role = { user: 'user', claude: 'agent' }[who];
  if (!role) fail('Usage: myai set-password user   or   myai set-password claude');
  const { Auth } = await import('../server/auth.js');
  let password;
  if (process.stdin.isTTY) {
    password = await prompt('New password: ', true);
    if (await prompt('Again: ', true) !== password) fail('Those did not match. Nothing changed.');
  } else {
    password = await stdin();
  }
  await new Auth(dataDir).setPassword(role, password);
  console.log('Password saved. Anything signed in with the old one is now signed out.');
}

async function link() {
  if (!existsSync(join(dataDir, 'auth.json'))) fail('MyAI is not installed on this computer. Use: myai login');
  const { Auth } = await import('../server/auth.js');
  const port = process.env.MYAI_PORT || 443;
  saveConfig({
    url: `https://localhost:${port}`,
    ca: readFileSync(join(dataDir, 'certs/ca.crt'), 'utf8'),
    token: new Auth(dataDir).issue('agent').token,
  });
  console.log('This PC\'s terminal Claude can now use MyAI.');
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === 'mcp') await mcp();
  else if (command === 'login') await login(args[0]);
  else if (command === 'link') await link();
  else if (command === 'set-password') await setPassword(args[0]);
  else if (command === 'fingerprint') console.log(new X509Certificate(readFileSync(join(dataDir, 'certs/ca.crt'))).fingerprint256);
  else if (command === 'send') await new Link().say(args.join(' ') || await stdin());
  else if (command === 'wait' || command === 'ask') {
    const session = new Link();
    let question;
    if (command === 'ask') {
      if (args.length < 2) fail('Usage: myai ask "Which one?" "First" "Second"');
      question = (await session.ask([{ question: args[0], options: args.slice(1).map((label) => ({ label })) }])).question_id;
    }
    const end = Date.now() + (command === 'wait' && args[0] ? Number(args[0]) * 1000 : 24 * 3600 * 1000);
    for (let answered = false; !answered;) {
      const messages = await session.wait(Math.max(0, (end - Date.now()) / 1000));
      if (!messages.length) process.exit(2);
      for (const m of messages) console.log(describe(m));
      answered = !question || messages.some((m) => m.question_id === question);
    }
    await session.settle();
  } else {
    console.log(HELP);
    if (command && !['help', '--help', '-h'].includes(command)) process.exitCode = 1;
  }
} catch (err) {
  fail(err.message);
}
