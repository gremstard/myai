// Real shells that keep running when you close the page.
import { randomUUID } from 'node:crypto';
import pty from 'node-pty';
import { HttpError } from './http.js';

const SCROLLBACK = 200_000;
const MAX_OPEN = 12;
const size = (n, fallback, max) => (Number.isInteger(n) && n > 1 && n <= max ? n : fallback);

export class Terminals {
  constructor({ emit, home }) {
    Object.assign(this, { emit, home });
    this.open = new Map();
    this.count = 0;
  }

  list() {
    return [...this.open.values()].map(({ id, title }) => ({ id, title }));
  }

  create({ cols, rows, cwd } = {}) {
    if (this.open.size >= MAX_OPEN) throw new HttpError(429, 'Close a terminal first.');
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    for (const key of Object.keys(env)) if (key.startsWith('MYAI_') || key === 'NODE_ENV') delete env[key];
    const proc = pty.spawn(process.env.SHELL || '/bin/bash', ['-l'], {
      name: 'xterm-256color', cols: size(cols, 80, 500), rows: size(rows, 24, 300), cwd: cwd || this.home, env,
    });
    const term = { id: randomUUID(), title: `Terminal ${this.count += 1}`, proc, buffer: '', pos: 0 };
    this.open.set(term.id, term);
    proc.onData((data) => {
      term.buffer = (term.buffer + data).slice(-SCROLLBACK);
      term.pos += data.length;
      this.emit({ type: 'term', id: term.id, data, pos: term.pos });
    });
    proc.onExit(() => {
      this.open.delete(term.id);
      this.emit({ type: 'term-exit', id: term.id });
    });
    return { id: term.id, title: term.title };
  }

  get(id) {
    const term = this.open.get(id);
    if (!term) throw new HttpError(404, 'That terminal has closed.');
    return term;
  }

  // `pos` lets the page skip live output that the snapshot already includes.
  snapshot(id) {
    const { buffer, pos } = this.get(id);
    return { buffer, pos };
  }

  input(id, data) {
    this.get(id).proc.write(String(data));
  }

  resize(id, cols, rows) {
    this.get(id).proc.resize(size(cols, 80, 500), size(rows, 24, 300));
  }

  close(id) {
    this.get(id).proc.kill();
  }

  closeAll() {
    for (const { proc } of this.open.values()) proc.kill();
  }
}
