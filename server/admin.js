// Runs single commands as root, each time with the password the user just typed.
// The password only ever travels through sudo's input: it is never stored, logged,
// or put on a command line, and sudo is told to forget it (-k).
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './http.js';

const run = promisify(execFile);
const LIMIT = 200_000;
// Invisible or direction-changing characters could make a command look like another one.
const TRICKS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;

export class Admin {
  constructor({ sudo = 'sudo', app = '/opt/myai', state = '/var/lib/myai-update' } = {}) {
    Object.assign(this, { sudo, app, state });
    this.last = Promise.resolve();
  }

  static readable(command) {
    if (typeof command !== 'string' || !command.trim() || command.length > 8000) throw new Error('Give one command, up to 8000 characters.');
    if (TRICKS.test(command)) throw new Error('The command contains invisible characters. Write it again without them.');
  }

  #sudo(password, args, { cwd = '/', ms } = {}) {
    return new Promise((resolve) => {
      const proc = spawn(this.sudo, ['-k', '-S', '--', ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '', done = false, cut = false;
      const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out: cut ? `… (cut)\n${out}` : out, err }); } };
      const timer = ms && setTimeout(() => { proc.kill(); finish(124); }, ms);
      proc.stdout.setEncoding('utf8').on('data', (d) => { out += d; if (out.length > LIMIT) { cut = true; out = out.slice(-LIMIT); } });
      proc.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4000); });
      proc.on('error', (e) => { err = e.message; finish(127); });
      proc.on('close', finish);
      // Something it left running may keep the output open.
      proc.on('exit', (code) => setTimeout(finish, 500, code));
      proc.stdin.on('error', () => {});
      proc.stdin.end(`${password}\n`);
    });
  }

  // One try at a time, so guesses can't be made in parallel.
  check(password) {
    const next = this.last.then(async () => {
      if (typeof password !== 'string' || !password || password.length > 500 || /[\r\n\0]/.test(password)) throw new HttpError(400, 'Type this PC\'s password.');
      const { code, err } = await this.#sudo(password, ['true'], { ms: 30_000 });
      if (code === 127) throw new HttpError(500, `sudo didn't start. ${err}`);
      if (code !== 0) throw new HttpError(400, 'That isn\'t this PC\'s password. It is the one for signing in to Xubuntu, not the MyAI one.');
    });
    this.last = next.catch(() => {});
    return next;
  }

  // The command gets an empty input, so it can never read the password.
  async run(password, command, cwd) {
    Admin.readable(command);
    const { code, out, err } = await this.#sudo(password, ['timeout', '-k', '10', '1800', '/bin/bash', '-c', 'exec </dev/null 2>&1; exec /bin/bash -c "$1"', 'myai', command], { cwd });
    return { code, out: out || (code ? err : '') };
  }

  // ---------- updating MyAI itself ----------

  #read(name) {
    try { return readFileSync(join(this.app, name), 'utf8').trim(); } catch { return ''; }
  }

  #source() {
    const source = this.#read('SOURCE'), version = this.#read('VERSION');
    if (!source || !version || !existsSync(join(source, '.git'))) throw new HttpError(409, 'This copy can\'t update itself. On the PC, run: cd ~/myai && git pull && ./install.sh');
    return { source, version };
  }

  async news() {
    const { source, version } = this.#source();
    const git = (...args) => run('git', ['-C', source, ...args], { timeout: 40_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).then((r) => r.stdout.trim());
    try { await git('fetch', '--quiet'); } catch { throw new HttpError(502, 'Couldn\'t look for updates. Is the PC online?'); }
    const list = await git('log', '--format=%s', `${version}..@{u}`);
    return { version: version.slice(0, 7), changes: list ? list.split('\n').slice(0, 30) : [] };
  }

  async progress() {
    let state = { state: 'none' };
    try { state = JSON.parse(readFileSync(join(this.state, 'state.json'), 'utf8')); } catch { return state; }
    if (state.state === 'running' && Date.now() - state.at * 1000 > 10_000) {
      const active = await run('systemctl', ['is-active', 'myai-update']).then(() => true, () => false);
      // It may have finished just now.
      if (!active) { try { state = JSON.parse(readFileSync(join(this.state, 'state.json'), 'utf8')); } catch { /* keep */ } if (state.state === 'running') state.state = 'failed'; }
    }
    if (state.state !== 'done') { try { state.log = readFileSync(join(this.state, 'log'), 'utf8').replace(/\x1b\[[\d;]*m/g, '').split('\n').slice(-15).join('\n').trim(); } catch { /* none yet */ } }
    return state;
  }

  // Runs outside MyAI's own service, because it restarts that service.
  async update(password, user) {
    const { source } = this.#source();
    if ((await this.progress()).state === 'running') throw new HttpError(409, 'An update is already running.');
    await this.check(password);
    const at = Math.floor(Date.now() / 1000);
    const { code, out, err } = await this.#sudo(password, ['systemd-run', '--quiet', '--collect', '--unit=myai-update', '/bin/bash', join(this.app, 'bin/update.sh'), user, source], { ms: 30_000 });
    if (code !== 0) throw new HttpError(500, `The update didn't start. ${(err || out).trim().split('\n').at(-1)}`);
    return { at };
  }
}
