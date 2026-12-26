// "Connected" chats: the replies come from a Claude running somewhere else
// (a terminal, the desktop app, or a browser signed in with the Claude password).
import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import { openRequests } from './store.js';

const ONLINE_MS = 90_000;

export class Bridge {
  constructor({ store, emit }) {
    Object.assign(this, { store, emit });
    this.waiters = new Map();
    this.seen = new Map();
    this.timers = new Map();
  }

  log(chat, event) {
    const full = this.store.append(chat, event);
    this.emit({ type: 'event', chat: chat.id, event: full });
    return full;
  }

  chat(id) {
    const chat = this.store.get(id);
    if (chat?.kind !== 'bridge') throw new HttpError(404, 'No connected chat with that id.');
    return chat;
  }

  connect(name) {
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'Give the chat a name.');
    const title = name.trim().slice(0, 80);
    let chat = this.store.list().find((c) => c.kind === 'bridge' && c.title === title);
    if (!chat) {
      chat = this.store.create({ kind: 'bridge', title, cursor: 0 });
      this.emit({ type: 'chats' });
    }
    this.touch(chat);
    return chat;
  }

  online(id) {
    return this.waiters.has(id) || Date.now() - (this.seen.get(id) ?? 0) < ONLINE_MS;
  }

  touch(chat) {
    const was = this.online(chat.id);
    this.seen.set(chat.id, Date.now());
    if (!was) this.emit({ type: 'online', chat: chat.id, online: true });
    // Say so when it goes quiet.
    clearTimeout(this.timers.get(chat.id));
    this.timers.set(chat.id, setTimeout(() => {
      if (!this.online(chat.id)) this.emit({ type: 'online', chat: chat.id, online: false });
    }, ONLINE_MS + 100).unref());
  }

  // Claude -> you
  say(chat, text) {
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'The message is empty.');
    this.touch(chat);
    return this.log(chat, { t: 'text', text });
  }

  ask(chat, questions) {
    const ok = Array.isArray(questions) && questions.length >= 1 && questions.length <= 4 && questions.every((q) =>
      typeof q?.question === 'string' && q.question && Array.isArray(q.options) && q.options.length <= 6
      && q.options.every((o) => typeof o?.label === 'string' && o.label));
    if (!ok) throw new HttpError(400, 'Send 1 to 4 questions, each with a question and a list of options that have labels.');
    this.touch(chat);
    return this.log(chat, { t: 'ask', id: randomUUID(), questions });
  }

  // You -> Claude
  send(chat, text, files = []) {
    this.log(chat, { t: 'user', text, files });
    this.#wake(chat);
  }

  answer(chat, id, { decision, message, answers }) {
    if (!openRequests(this.store.events(chat.id)).has(id)) return false;
    this.log(chat, decision === 'deny'
      ? { t: 'resolve', id, decision, message }
      : { t: 'resolve', id, decision: 'answered', answers });
    this.#wake(chat);
    return true;
  }

  unread(chat) {
    return this.store.events(chat.id)
      .filter((e) => e.seq > (chat.cursor ?? 0) && (e.t === 'user' || e.t === 'resolve'))
      .map((e) => (e.t === 'user'
        ? { seq: e.seq, type: 'message', text: e.text, files: e.files ?? [] }
        : { seq: e.seq, type: 'answer', question_id: e.id, declined: e.decision === 'deny', message: e.message, answers: e.answers }));
  }

  #wake(chat) {
    for (const wake of this.waiters.get(chat.id) ?? []) wake();
  }

  // Long poll. Messages are marked read by the *next* call's `ack`, so a dropped
  // connection never loses one.
  async wait(chat, { ack, timeout, signal }) {
    if (Number.isInteger(ack) && ack > (chat.cursor ?? 0)) {
      chat.cursor = Math.min(ack, this.store.events(chat.id).at(-1)?.seq ?? 0);
      this.store.save(chat);
    }
    this.touch(chat);
    if (!this.unread(chat).length && timeout > 0) {
      await new Promise((resolve) => {
        const set = this.waiters.get(chat.id) ?? new Set();
        this.waiters.set(chat.id, set);
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          set.delete(done);
          if (!set.size) this.waiters.delete(chat.id);
          resolve();
        };
        const timer = setTimeout(done, timeout * 1000);
        set.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
      this.touch(chat);
    }
    return this.unread(chat);
  }

  close() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const set of this.waiters.values()) for (const wake of [...set]) wake();
  }
}
