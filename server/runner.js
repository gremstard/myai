// Runs Claude on this PC for "local" chats, through the Claude Agent SDK.
// It uses whatever login `claude` already has for this Linux user.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { openRequests } from './store.js';

export const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const MAX_RESULT = 20_000;

const resultText = (content) => {
  const text = typeof content === 'string'
    ? content
    : (content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n… (cut)` : text;
};

export class Runner {
  constructor({ store, emit, query, workspace }) {
    Object.assign(this, { store, emit, query, workspace });
    this.active = new Map();
    // Anything still waiting when the server last stopped can't be answered now.
    for (const chat of store.list()) {
      if (chat.kind !== 'local') continue;
      for (const id of openRequests(store.events(chat.id)).keys()) {
        store.append(chat, { t: 'resolve', id, decision: 'cancelled' });
      }
    }
  }

  log(chat, event) {
    const full = this.store.append(chat, event);
    this.emit({ type: 'event', chat: chat.id, event: full });
    return full;
  }

  state(chatId) {
    const run = this.active.get(chatId);
    return { running: Boolean(run), partial: run?.partial ?? '', queued: run?.queue.length ?? 0 };
  }

  send(chat, text, files = []) {
    this.log(chat, { t: 'user', text, files });
    const prompt = files.length ? `${text}\n\nAttached files:\n${files.map((f) => `- ${f}`).join('\n')}` : text;
    const run = this.active.get(chat.id);
    if (run) {
      run.queue.push(prompt);
      return;
    }
    const fresh = { queue: [prompt], pending: new Map(), partial: '', stopped: false };
    this.active.set(chat.id, fresh);
    this.#drain(chat, fresh);
  }

  async #drain(chat, run) {
    this.emit({ type: 'state', chat: chat.id, running: true });
    try {
      while (run.queue.length && !run.stopped) await this.#turn(chat, run, run.queue.shift());
    } finally {
      this.active.delete(chat.id);
      this.emit({ type: 'state', chat: chat.id, running: false });
    }
  }

  async #turn(chat, run, prompt) {
    let finish;
    const finished = new Promise((resolve) => { finish = resolve; });
    // Permission prompts need the input stream to stay open for the whole turn.
    async function* input() {
      yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null };
      await finished;
    }
    run.abort = new AbortController();
    run.failed = false;
    try {
      const cwd = chat.cwd || this.workspace;
      if (!existsSync(cwd)) throw new Error(`The folder ${cwd} doesn't exist any more.`);
      const mode = MODES.includes(chat.mode) ? chat.mode : 'default';
      const stream = this.query({
        prompt: input(),
        options: {
          cwd,
          abortController: run.abort,
          permissionMode: mode,
          ...(mode === 'bypassPermissions' && { allowDangerouslySkipPermissions: true }),
          ...(chat.model && { model: chat.model }),
          ...(chat.sessionId && { resume: chat.sessionId }),
          thinking: { type: 'adaptive', display: 'summarized' },
          includePartialMessages: true,
          settingSources: ['user', 'project', 'local'],
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: 'You are being used through MyAI, a private web page the user opens from other devices. '
              + 'They cannot see this PC\'s screen. Replies are shown as Markdown. '
              + 'They can open files you create in the Files tab, so give full paths.',
          },
          canUseTool: (tool, toolInput, info) => this.#request(chat, run, tool, toolInput, info),
        },
      });
      run.stream = stream;
      for await (const message of stream) {
        this.#handle(chat, run, message);
        if (message.type === 'result') finish();
      }
    } catch (err) {
      // The SDK also throws after an error result, which is already in the chat.
      if (!run.stopped && !run.failed) this.log(chat, { t: 'error', text: err.message || String(err) });
    } finally {
      finish();
      run.partial = '';
      for (const [id, request] of run.pending) request.cancel(id);
    }
  }

  #handle(chat, run, m) {
    if (m.type === 'system' && m.subtype === 'init' && m.session_id !== chat.sessionId) {
      chat.sessionId = m.session_id;
      this.store.save(chat);
    } else if (m.type === 'stream_event' && !m.parent_tool_use_id) {
      const delta = m.event?.delta;
      if (m.event?.type === 'content_block_delta' && delta?.type === 'text_delta') {
        run.partial += delta.text;
        this.emit({ type: 'delta', chat: chat.id, text: delta.text });
      }
    } else if (m.type === 'assistant' && m.error) {
      // The error result that follows says the same thing.
      run.partial = '';
    } else if (m.type === 'assistant') {
      for (const block of m.message.content) {
        const sub = Boolean(m.parent_tool_use_id);
        if (block.type === 'thinking' && block.thinking?.trim() && !sub) {
          this.log(chat, { t: 'thinking', text: block.thinking });
        } else if (block.type === 'text' && block.text.trim() && !sub) {
          run.partial = '';
          this.log(chat, { t: 'text', text: block.text });
        } else if (block.type === 'tool_use' && block.name !== 'AskUserQuestion') {
          this.log(chat, { t: 'tool', id: block.id, name: block.name, input: block.input, sub });
        }
      }
    } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
      for (const block of m.message.content) {
        if (block.type !== 'tool_result') continue;
        this.log(chat, { t: 'result', id: block.tool_use_id, text: resultText(block.content), error: Boolean(block.is_error) });
      }
    } else if (m.type === 'result' && m.is_error && !run.stopped) {
      const text = m.errors?.join('\n') || m.result || `Claude stopped early (${m.subtype}).`;
      run.failed = true;
      this.log(chat, { t: 'error', text });
    }
  }

  #request(chat, run, tool, input, { signal, suggestions }) {
    return new Promise((resolve) => {
      const id = randomUUID();
      const settle = (event, answer) => {
        if (!run.pending.delete(id)) return;
        this.log(chat, { t: 'resolve', id, ...event });
        resolve(answer);
      };
      const cancel = () => settle({ decision: 'cancelled' }, { behavior: 'deny', message: 'The user stopped this.' });
      run.pending.set(id, { tool, input, suggestions, settle, cancel });
      signal?.addEventListener('abort', cancel, { once: true });
      this.log(chat, tool === 'AskUserQuestion'
        ? { t: 'ask', id, questions: input.questions }
        : { t: 'perm', id, tool, input, canAlways: Boolean(suggestions?.length) });
    });
  }

  answer(chat, id, { decision, message, answers }) {
    const request = this.active.get(chat.id)?.pending.get(id);
    if (!request) return false;
    const { input, suggestions, settle } = request;
    if (decision === 'deny') {
      settle({ decision, message }, { behavior: 'deny', message: message || 'The user said no.' });
    } else if (request.tool === 'AskUserQuestion') {
      settle({ decision: 'answered', answers }, { behavior: 'allow', updatedInput: { questions: input.questions, answers } });
    } else {
      const always = decision === 'always' && suggestions?.length;
      settle(
        { decision: always ? 'always' : 'allow' },
        { behavior: 'allow', updatedInput: input, ...(always && { updatedPermissions: suggestions }) },
      );
    }
    return true;
  }

  stop(chatId) {
    const run = this.active.get(chatId);
    if (!run || run.stopped) return;
    run.stopped = true;
    run.queue.length = 0;
    this.log(this.store.get(chatId), { t: 'stopped' });
    run.abort?.abort();
  }

  stopAll() {
    for (const id of [...this.active.keys()]) this.stop(id);
  }
}
