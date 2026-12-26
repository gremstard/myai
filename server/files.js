// File manager. Reaches whatever the Linux user running MyAI can reach.
import { createReadStream, createWriteStream } from 'node:fs';
import { access, cp, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, normalize, parse } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './http.js';

const MAX_EDIT = 2 * 1024 * 1024;
// SVG is left out on purpose: it can carry scripts.
const IMAGES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

const PREVIEWS = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.pdf': 'application/pdf' };

const exists = (path) => lstat(path).then(() => true, () => false);

export class Files {
  constructor(home) {
    this.home = home;
    this.trash = join(home, '.local/share/Trash');
  }

  path(p) {
    if (!p) return this.home;
    if (typeof p !== 'string' || p.includes('\0')) throw new HttpError(400, 'That path is not valid.');
    const full = normalize(p === '~' || p.startsWith('~/') ? join(this.home, p.slice(1)) : p);
    if (!isAbsolute(full)) throw new HttpError(400, 'Use a full path.');
    return full.length > 1 ? full.replace(/\/+$/, '') : full;
  }

  async list(p) {
    const dir = this.path(p);
    const entries = await Promise.all((await readdir(dir, { withFileTypes: true })).map(async (e) => {
      const info = await stat(join(dir, e.name)).catch(() => null);
      return { name: e.name, dir: info?.isDirectory() ?? false, size: info?.size ?? 0, mtime: info?.mtimeMs ?? 0, broken: !info };
    }));
    entries.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { path: dir, parent: dir === '/' ? null : dirname(dir), home: this.home, entries };
  }

  async read(p) {
    const file = this.path(p);
    const info = await stat(file);
    if (!info.isFile()) throw new HttpError(400, 'That is not a regular file.');
    if (IMAGES[extname(file).toLowerCase()]) return { path: file, kind: 'image', size: info.size };
    if (extname(file).toLowerCase() === '.pdf') return { path: file, kind: 'pdf', size: info.size };
    if (info.size > MAX_EDIT) return { path: file, kind: 'binary', size: info.size };
    const data = await readFile(file);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch { /* not text */ }
    if (text === undefined || text.includes('\0')) return { path: file, kind: 'binary', size: info.size };
    return { path: file, kind: 'text', html: Boolean(PREVIEWS[extname(file).toLowerCase()]), text, mtime: info.mtimeMs, size: info.size };
  }

  // `mtime` is what the editor loaded. If the file moved on since, don't clobber it.
  async write(p, text, mtime) {
    const file = this.path(p);
    if (typeof text !== 'string') throw new HttpError(400, 'Nothing to save.');
    const current = await stat(file).catch(() => null);
    if (mtime == null && current) throw new HttpError(409, 'A file with that name already exists.');
    if (mtime != null && mtime !== 'force' && current?.mtimeMs !== mtime) {
      throw new HttpError(409, 'This file changed since you opened it.');
    }
    await writeFile(file, text);
    return { path: file, mtime: (await stat(file)).mtimeMs };
  }

  async mkdir(p) {
    const dir = this.path(p);
    if (await exists(dir)) throw new HttpError(409, 'Something with that name already exists.');
    await mkdir(dir);
    return { path: dir };
  }

  async move(from, to) {
    const source = this.path(from), target = this.path(to);
    if (await exists(target)) throw new HttpError(409, 'Something with that name already exists.');
    await relocate(source, target);
    return { path: target };
  }

  // Deleting moves to the desktop's normal trash, so it can be undone there.
  async remove(p) {
    const path = this.path(p);
    if (path === '/' || path === this.home || this.trash.startsWith(`${path}/`) || path === this.trash) {
      throw new HttpError(400, 'That folder can\'t be deleted from here.');
    }
    if (path.startsWith(`${this.trash}/`)) throw new HttpError(400, 'That is already in the trash.');
    await lstat(path);
    await mkdir(join(this.trash, 'files'), { recursive: true, mode: 0o700 });
    await mkdir(join(this.trash, 'info'), { recursive: true, mode: 0o700 });
    const name = await this.#free(join(this.trash, 'files'), basename(path));
    const info = join(this.trash, 'info', `${name}.trashinfo`);
    const when = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
    await writeFile(info, `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=${when}\n`);
    try {
      await relocate(path, join(this.trash, 'files', name));
    } catch (err) {
      await rm(info, { force: true });
      throw err;
    }
    return { trashed: name };
  }

  async #free(dir, name) {
    const { name: stem, ext } = parse(name);
    for (let n = 1; ; n += 1) {
      const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
      if (!await exists(join(dir, candidate))) return candidate;
    }
  }

  async upload(dirPath, name, stream) {
    const dir = this.path(dirPath);
    if (!name || name !== basename(name) || name === '.' || name === '..' || name.includes('\0')) {
      throw new HttpError(400, 'That file name is not valid.');
    }
    await mkdir(dir, { recursive: true });
    await access(dir);
    const part = join(dir, `.myai-upload-${randomUUID()}`);
    try {
      await pipeline(stream, createWriteStream(part, { flags: 'wx' }));
      const target = join(dir, await this.#free(dir, name));
      await rename(part, target);
      return { path: target };
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
  }

  // Shows a page or PDF inside the site. Pages run sealed off: they can't read
  // the site's sign-in, call its API, or load anything from the internet.
  async preview(p, res) {
    const file = this.path(p);
    const type = PREVIEWS[extname(file).toLowerCase()];
    if (!type) throw new HttpError(400, 'That file has no preview.');
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': 'private, no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': type === 'application/pdf'
        ? "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; object-src 'self'; frame-ancestors 'self'"
        : "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'self'",
    });
    res.end(data);
  }

  async download(p, res, inline) {
    const file = this.path(p);
    const info = await stat(file);
    if (!info.isFile()) throw new HttpError(400, 'Only files can be downloaded.');
    const image = inline && IMAGES[extname(file).toLowerCase()];
    res.writeHead(200, {
      'Content-Type': image || 'application/octet-stream',
      'Content-Length': info.size,
      'Content-Disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(basename(file)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      'Cache-Control': 'private, no-store',
    });
    // Cap the read at the announced size, in case the file is still growing.
    if (info.size === 0) return res.end();
    await pipeline(createReadStream(file, { end: info.size - 1 }), res);
  }
}

async function relocate(from, to) {
  try {
    await rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    // Different disk: copy everything first, only then remove the original.
    await cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true });
  }
}
