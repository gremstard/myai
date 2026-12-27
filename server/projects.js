// Project folders, and what changed in them. Changes come from git.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { HttpError } from './http.js';

const EMPTY = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SKIP = new Set(['node_modules', '__pycache__', 'venv', 'dist', 'build', 'target']);
const MAX_DIFF = 1_500_000;

const git = (cwd, args, { timeout = 15_000, ok = [0] } = {}) => new Promise((resolve, reject) => {
  execFile('git', args, { cwd, timeout, maxBuffer: 32e6, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes' } }, (err, out, text) => {
    if (err && !ok.includes(err.code)) reject(new HttpError(400, `Git: ${text.trim().split('\n').at(-1) || err.message}`));
    else resolve(out);
  });
});
const isRepo = (cwd) => git(cwd, ['rev-parse', '--is-inside-work-tree']).then((o) => o.trim() === 'true', () => false);

export class Projects {
  constructor({ store, workspace, files }) {
    Object.assign(this, { store, workspace, files });
  }

  async list() {
    const used = new Map();
    for (const c of this.store.list()) if (c.kind === 'local' && c.cwd && !used.has(c.cwd)) used.set(c.cwd, c.updated);
    for (const e of await readdir(this.workspace, { withFileTypes: true })) {
      const path = join(this.workspace, e.name);
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'uploads' && !used.has(path)) used.set(path, (await stat(path)).mtimeMs);
    }
    used.delete(this.workspace);
    return [...used].filter(([path]) => existsSync(path)).sort((a, b) => b[1] - a[1]).slice(0, 40)
      .map(([path, at]) => ({ path, name: basename(path) || path, used: at, git: existsSync(join(path, '.git')) }));
  }

  async create({ name, url }) {
    if (url !== undefined) {
      // Only addresses that fetch over the network. Git also accepts ones that run commands.
      if (typeof url !== 'string' || !/^(https:\/\/|git@[\w.-]+:)[^\s]+$/.test(url)) throw new HttpError(400, 'Use an address that starts with https:// or git@.');
      name ||= url.replace(/\/+$/, '').split(/[/:]/).at(-1).replace(/\.git$/, '');
    }
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 80 || /[/\\\0]/.test(name) || name.startsWith('.') || name.startsWith('-')) throw new HttpError(400, 'Choose a different project name.');
    const path = join(this.workspace, name);
    if (existsSync(path)) throw new HttpError(409, 'A project with that name already exists.');
    if (url) await git(this.workspace, ['clone', '--', url, path], { timeout: 10 * 60_000 });
    else {
      await mkdir(path);
      await git(path, ['init', '-q', '-b', 'main']).catch(() => {});
    }
    return { path };
  }

  async changes(p) {
    const cwd = this.files.path(p);
    if (!await isRepo(cwd)) return { repo: false };
    const head = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).then(() => 'HEAD', () => EMPTY);
    const [branch, diff, others] = await Promise.all([
      git(cwd, ['branch', '--show-current']),
      git(cwd, ['diff', '--no-ext-diff', '--no-color', '--no-renames', '--relative', head, '--', '.']),
      git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
    ]);
    const list = diff.slice(0, MAX_DIFF).split(/^(?=diff --git )/m).filter(Boolean).map((text) => {
      const at = text.search(/^@@/m);
      const name = /^\+\+\+ (?:b\/)?(.+?)\t?$/m.exec(text)?.[1], old = /^--- (?:a\/)?(.+?)\t?$/m.exec(text)?.[1];
      const path = name && name !== '/dev/null' ? name : old && old !== '/dev/null' ? old : /^diff --git a\/(.*) b\/\1$/m.exec(text)?.[1] ?? '?';
      return { path, state: /^new file/m.test(text) ? 'new' : /^deleted file/m.test(text) ? 'deleted' : 'changed', diff: at < 0 ? '' : text.slice(at) };
    });
    let room = MAX_DIFF;
    for (const path of others.split('\0').filter(Boolean).slice(0, 200)) {
      let text = '';
      try {
        const full = join(cwd, path), info = await stat(full);
        if (info.isFile() && info.size < Math.min(room, 200_000)) {
          const data = await readFile(full, 'utf8');
          if (!data.includes('\0') && !data.includes('\uFFFD')) {
            const lines = data.replace(/\n$/, '').split('\n');
            text = data ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}` : '';
            room -= info.size;
          }
        }
      } catch { continue; }
      list.push({ path, state: 'new', untracked: true, diff: text });
    }
    return { repo: true, branch: branch.trim(), cut: diff.length > MAX_DIFF, files: list.sort((a, b) => a.path.localeCompare(b.path)) };
  }

  async track(p) {
    const cwd = this.files.path(p);
    if (cwd === this.files.home) throw new HttpError(400, 'Choose a project folder first. Your whole home folder is too much to track.');
    await git(cwd, ['init', '-q', '-b', 'main']);
    return {};
  }

  async commit(p, message) {
    const cwd = this.files.path(p);
    if (typeof message !== 'string' || !message.trim()) throw new HttpError(400, 'Describe the change.');
    const named = await git(cwd, ['config', 'user.email']).then((o) => o.trim(), () => '');
    await git(cwd, ['add', '-A', '--', '.']);
    await git(cwd, [...(named ? [] : ['-c', 'user.name=MyAI', '-c', 'user.email=myai@localhost']), 'commit', '-q', '-m', message.trim(), '--', '.'], { timeout: 60_000 });
    return {};
  }

  async undo(p, path) {
    const cwd = this.files.path(p);
    const change = (await this.changes(cwd)).files?.find((f) => f.path === path);
    if (!change) throw new HttpError(404, 'That file has no changes.');
    const staged = change.state === 'new' && !change.untracked;
    if (staged) await git(cwd, ['rm', '-q', '--cached', '-f', '--', path]);
    // New files go to the trash, so even this can be undone.
    if (change.state === 'new') await this.files.remove(join(cwd, path));
    else await git(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', `:(literal)${path}`]);
    return {};
  }

  // Files to offer after typing "@".
  async find(p, text) {
    const cwd = this.files.path(p);
    let all;
    if (await isRepo(cwd)) all = (await git(cwd, ['ls-files', '-co', '--exclude-standard', '-z', '--', '.'])).split('\0').filter(Boolean);
    else {
      all = [];
      const queue = [''];
      while (queue.length && all.length < 5000) {
        const dir = queue.shift();
        for (const e of await readdir(join(cwd, dir), { withFileTypes: true }).catch(() => [])) {
          if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
          if (e.isDirectory()) queue.push(join(dir, e.name)); else all.push(join(dir, e.name));
        }
      }
    }
    const want = String(text ?? '').toLowerCase();
    const score = (f) => { const l = f.toLowerCase(), b = basename(l); return b.startsWith(want) ? 0 : b.includes(want) ? 1 : l.includes(want) ? 2 : 3; };
    return all.map((f) => [score(f), f]).filter(([s]) => s < 3).sort((a, b) => a[0] - b[0] || a[1].length - b[1].length).slice(0, 12).map(([, f]) => f);
  }
}
