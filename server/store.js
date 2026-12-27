// Chats on disk: <id>.json holds the details, <id>.jsonl the events, one per line.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class Store {
  constructor(dataDir) {
    this.dir = join(dataDir, 'chats');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.chats = new Map();
    this.logs = new Map();
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const chat = JSON.parse(readFileSync(join(this.dir, name), 'utf8'));
        this.chats.set(chat.id, chat);
      } catch (err) {
        console.error(`Skipping unreadable chat ${name}: ${err.message}`);
      }
    }
  }

  list() {
    return [...this.chats.values()].sort((a, b) => b.updated - a.updated);
  }

  get(id) {
    return this.chats.get(id);
  }

  create(fields) {
    const now = Date.now();
    const chat = { id: randomUUID(), title: 'New chat', kind: 'local', created: now, updated: now, ...fields };
    this.chats.set(chat.id, chat);
    this.save(chat);
    return chat;
  }

  save(chat) {
    const file = join(this.dir, `${chat.id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(chat), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  events(id) {
    let log = this.logs.get(id);
    if (!log) {
      const file = join(this.dir, `${id}.jsonl`);
      log = [];
      if (existsSync(file)) {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          // A crash can leave one half-written line; skip it, keep the rest.
          try { if (line) log.push(JSON.parse(line)); } catch { /* skip */ }
        }
      }
      this.logs.set(id, log);
    }
    return log;
  }

  append(chat, event) {
    const log = this.events(chat.id);
    const full = { seq: Math.max(log.at(-1)?.seq ?? 0, chat.seq ?? 0) + 1, at: Date.now(), ...event };
    appendFileSync(join(this.dir, `${chat.id}.jsonl`), `${JSON.stringify(full)}\n`, { mode: 0o600 });
    log.push(full);
    chat.updated = full.at;
    this.save(chat);
    return full;
  }

  // Writes the whole log again, after an old event changed.
  rewrite(chat) {
    const file = join(this.dir, `${chat.id}.jsonl`);
    writeFileSync(`${file}.tmp`, this.events(chat.id).map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    this.save(chat);
  }

  // Moves events to the end, in the order given, with new numbers.
  move(chat, events) {
    const log = this.events(chat.id).filter((e) => !events.includes(e));
    let seq = Math.max(chat.seq ?? 0, this.events(chat.id).at(-1)?.seq ?? 0);
    for (const e of events) { seq += 1; e.seq = seq; log.push(e); }
    chat.seq = seq;
    this.logs.set(chat.id, log);
    this.rewrite(chat);
  }

  // Drops event `seq` and everything after it. Numbers are never used twice.
  truncate(chat, seq) {
    const log = this.events(chat.id);
    chat.seq = log.at(-1)?.seq ?? 0;
    this.logs.set(chat.id, log.filter((e) => e.seq < seq));
    this.rewrite(chat);
  }

  // Drops one event, such as a message that was never sent.
  drop(chat, event) {
    const log = this.events(chat.id);
    chat.seq = Math.max(chat.seq ?? 0, log.at(-1)?.seq ?? 0);
    this.logs.set(chat.id, log.filter((e) => e !== event));
    this.rewrite(chat);
  }

  remove(id) {
    this.chats.delete(id);
    this.logs.delete(id);
    rmSync(join(this.dir, `${id}.json`), { force: true });
    rmSync(join(this.dir, `${id}.jsonl`), { force: true });
  }
}

// Questions and permission requests in a log that nobody has answered yet.
export function openRequests(events) {
  const open = new Map();
  for (const e of events) {
    if (e.t === 'ask' || e.t === 'perm') open.set(e.id, e);
    if (e.t === 'resolve') open.delete(e.id);
  }
  return open;
}
