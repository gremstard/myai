// The panel next to a chat: the website being built, what changed, and the project's files.

// ----- comparing text -----

// Lines of a small edit, marked as kept, removed or added.
export function compare(before, after) {
  const a = before ? before.split('\n') : [], b = after ? after.split('\n') : [];
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end += 1;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  const out = a.slice(Math.max(0, start - 3), start).map((t) => [' ', t]);
  if (x.length * y.length > 250_000) out.push(...x.map((t) => ['-', t]), ...y.map((t) => ['+', t]));
  else {
    const w = y.length + 1, best = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i -= 1) for (let j = y.length - 1; j >= 0; j -= 1) best[i * w + j] = x[i] === y[j] ? best[(i + 1) * w + j + 1] + 1 : Math.max(best[(i + 1) * w + j], best[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push([' ', x[i]]); i += 1; j += 1; } else if (i < x.length && (j === y.length || best[(i + 1) * w + j] >= best[i * w + j + 1])) { out.push(['-', x[i]]); i += 1; } else { out.push(['+', y[j]]); j += 1; }
    }
  }
  out.push(...a.slice(a.length - end, a.length - end + 3).map((t) => [' ', t]));
  return out;
}
export const count = (lines) => [lines.filter(([k]) => k === '+').length, lines.filter(([k]) => k === '-').length];

const CLASS = { '+': 'add', '-': 'del', '@': 'hunk' };
export function drawLines(el, lines, numbers) {
  const box = el('div', { className: 'diff' });
  let n = 0;
  box.append(...lines.slice(0, 4000).map(([kind, text]) => {
    if (kind === '@') n = Number(/\+(\d+)/.exec(text)?.[1] ?? 1) - 1;
    else if (kind !== '-') n += 1;
    const row = el('div', { className: `line ${CLASS[kind] ?? ''}` }, numbers && el('span', { className: 'num', textContent: kind === '@' ? '' : kind === '-' ? '−' : n }), el('span', { textContent: kind === '@' ? '⋯' : text || ' ' }));
    if (kind !== '@') Object.assign(row.dataset, { n: kind === '-' ? '' : n, text });
    return row;
  }));
  if (lines.length > 4000) box.append(el('p', { className: 'note', textContent: 'Only the first 4,000 lines are shown.' }));
  return box;
}

// ----- the panel -----

export function createPanel({ $, el, api, post, q, ask, toast, short, bytes, fileUrl, markdown, cwd, write, editFile, look, lastSite }) {
  let view = 'site', site = null, dir = null, comments = [], ticket = 0;
  const body = $('panel-body');
  const act = (fn) => async (e) => { try { await fn(e); } catch (err) { toast(err.message); } };
  const button = (textContent, fn, props = {}) => el('button', { type: 'button', textContent, onclick: act(fn), ...props });
  const note = (textContent) => el('p', { className: 'note', textContent });
  const visible = () => !$('panel').hidden;

  function show(name) {
    view = name;
    $('panel').hidden = false;
    $('panel-open').setAttribute('aria-expanded', 'true');
    for (const b of $('panel-tabs').children) b.toggleAttribute('aria-current', b.dataset.view === (name === 'file' ? 'files' : name));
  }
  function close() {
    $('panel').hidden = true;
    $('panel-open').setAttribute('aria-expanded', 'false');
    body.replaceChildren(); // Stops whatever the site was playing.
  }
  // Slow answers for a view you already left are dropped.
  async function load(name, fn) {
    show(name);
    const mine = ticket += 1;
    try {
      const nodes = await fn();
      if (mine === ticket && visible()) body.replaceChildren(...nodes);
    } catch (err) { if (mine === ticket) body.replaceChildren(note(err.message)); }
  }

  // --- website ---
  const openSite = (next) => load('site', async () => {
    if (next) site = next;
    const running = await api('/api/sites');
    // Only guess within this project. Other programs on the PC may be listening too.
    const mine = running.find((s) => s.cwd === cwd() || s.cwd.startsWith(`${cwd()}/`));
    site ??= lastSite() ?? (mine && { port: mine.port }) ?? null;
    if (!site) {
      return [el('div', { className: 'pad' }, el('h3', { textContent: 'No website is running' }), note('When Claude starts one, it opens here. You can also open an HTML file from Files.'),
        button('Ask Claude to start it', () => write('Start this project\'s website and show it to me.')), ' ', button('Look again', () => openSite()),
        running.length > 0 && el('h3', { textContent: 'Running in other projects' }), ...running.map((s) => button(`${s.cwd.split('/').at(-1)} (port ${s.port})`, () => openSite({ port: s.port }))))];
    }
    const pick = el('select', { ariaLabel: 'Website' }, ...running.map((s) => el('option', { value: s.port, textContent: `${s.cwd.split('/').at(-1)} (port ${s.port})` })));
    if (site.path) pick.prepend(el('option', { value: 'file', textContent: site.path.split('/').at(-1) }));
    else if (!running.some((s) => s.port === site.port)) pick.prepend(el('option', { value: site.port, textContent: `Port ${site.port}` }));
    pick.value = site.path ? 'file' : site.port;
    pick.onchange = () => { if (pick.value !== 'file') openSite({ port: Number(pick.value) }); };
    const bar = el('div', { className: 'row tools' }, pick);
    let made;
    try { made = await post('/api/sites', site); } catch (err) {
      const gone = site;
      site = null;
      return [bar, el('div', { className: 'pad' }, note(err.message), button('Try again', () => openSite(gone)))];
    }
    const url = made.url ?? `${location.protocol}//${location.hostname}:${made.gate}${made.path}`;
    const frame = el('iframe', { title: 'Website preview', src: url });
    // It has its own origin, so it can run normally but can't reach this page.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads');
    const stage = el('div', { className: 'stage' }, frame);
    const phone = button('Phone size', () => { phone.setAttribute('aria-pressed', stage.classList.toggle('small')); });
    phone.setAttribute('aria-pressed', 'false');
    bar.append(button('Reload', () => { frame.src = url; }), phone, el('a', { className: 'button', href: url, target: '_blank', rel: 'noopener', textContent: 'New tab' }));
    return [bar, stage];
  });

  // --- changes ---
  const openChanges = () => load('changes', async () => {
    const at = cwd(), c = await api(`/api/changes?cwd=${q(at)}`);
    if (!c.repo) {
      return [el('div', { className: 'pad' }, el('h3', { textContent: 'Changes aren\'t tracked here' }), note(`Turn on Git for ${short(at)} to see every change Claude makes, and undo it.`),
        button('Track changes', async () => { await post('/api/changes/track', { cwd: at }); await openChanges(); }, { className: 'primary' }))];
    }
    const send = button('', () => {
      write(`Please change these:\n${comments.map((x) => `- ${x.path}${x.n ? `:${x.n}` : ''}${x.text ? ` (\`${x.text.trim().slice(0, 120)}\`)` : ''}: ${x.said}`).join('\n')}`);
      comments = [];
      openChanges();
    }, { className: 'primary' });
    const label = () => { send.hidden = !comments.length; send.textContent = `Send ${comments.length} comment${comments.length === 1 ? '' : 's'}`; };
    label();
    const comment = async (path, row) => {
      const said = await ask({ title: 'Comment for Claude', text: `${path}${row?.dataset.n ? `, line ${row.dataset.n}` : ''}`, value: '', ok: 'Add' });
      if (!said) return;
      comments.push({ path, n: row?.dataset.n, text: row?.dataset.text, said });
      (row ?? body.querySelector(`[data-file="${CSS.escape(path)}"] summary`)).after(el('p', { className: 'comment', textContent: said }));
      label();
    };
    const bar = el('div', { className: 'row tools' }, el('span', { className: 'grow note', textContent: `${c.branch || 'No branch'}, ${c.files.length} changed` }), send, button('Refresh', openChanges),
      c.files.length > 0 && button('Commit', async () => {
        const message = await ask({ title: 'Commit these changes', text: 'Saves this version in the project\'s history.', value: '', ok: 'Commit' });
        if (message) { await post('/api/changes/commit', { cwd: at, message }); toast('Committed.'); await openChanges(); }
      }));
    if (!c.files.length) return [bar, el('div', { className: 'pad' }, note('No changes since the last commit.'))];
    return [bar, el('div', { className: 'pad' }, c.cut && note('There is too much to show it all.'), c.files.length > 1 && note('Tap a line to comment on it.'), ...c.files.map((f) => {
      const lines = f.diff.split('\n').filter((l) => l && l[0] !== '\\').map((l) => (l[0] === '@' ? ['@', l] : [l[0], l.slice(1)]));
      const [plus, minus] = count(lines);
      const node = el('details', { className: 'change', open: c.files.length < 6 && lines.length < 400 }, el('summary', {}, el('span', { className: 'grow', textContent: f.path }), el('span', { className: 'plus', textContent: `+${plus}` }), el('span', { className: 'minus', textContent: `−${minus}` })),
        el('div', { className: 'row' }, f.state !== 'deleted' && button('Open', () => openFile(`${at}/${f.path}`)), button('Comment', () => comment(f.path)),
          button('Undo', async () => {
            if (!await ask({ title: `Undo the changes to ${f.path}?`, text: f.state === 'new' ? 'It\'s a new file, so it moves to the trash.' : 'It goes back to the last committed version. Your changes to it since then are lost.', ok: 'Undo', danger: true })) return;
            await post('/api/changes/undo', { cwd: at, path: f.path });
            await openChanges();
          }, { className: 'danger' })),
        lines.length ? drawLines(el, lines, true) : note(f.state === 'deleted' ? 'Deleted.' : 'Not text, or empty.'));
      node.dataset.file = f.path;
      node.addEventListener('click', act((e) => { const row = e.target.closest('.line:not(.hunk)'); if (row && !String(getSelection())) return comment(f.path, row); return null; }));
      return node;
    }))];
  });

  // --- files ---
  const openFiles = (path) => load('files', async () => {
    const list = await api(`/api/files?path=${q(path ?? dir ?? cwd())}`);
    dir = list.path;
    const at = (name) => `${list.path === '/' ? '' : list.path}/${name}`;
    return [el('div', { className: 'row tools' }, button('Up', () => openFiles(list.parent), { disabled: !list.parent }), el('span', { className: 'grow path', textContent: short(list.path) })),
      el('div', { className: 'pad list' }, ...list.entries.filter((e) => !e.name.startsWith('.')).map((e) => button(e.name + (e.dir ? '/' : ''), () => (e.dir ? openFiles(at(e.name)) : openFile(at(e.name))), { className: e.dir ? 'dir' : '' })), !list.entries.length && note('This folder is empty.'))];
  });

  const openFile = (path, line) => load('file', async () => {
    const f = await api(`/api/files/read?path=${q(path)}`), src = fileUrl('download?inline&', f.path);
    const bar = el('div', { className: 'row tools' }, button('Files', () => openFiles(f.path.slice(0, f.path.lastIndexOf('/')) || '/')), el('span', { className: 'grow path', textContent: f.path.split('/').at(-1), title: f.path }),
      f.html && button('Open as website', () => openSite({ path: f.path }), { className: 'primary' }), f.kind === 'text' && button('Edit', () => editFile(f.path)), el('a', { className: 'button', href: fileUrl('download?', f.path), download: '', textContent: 'Download' }));
    if (f.kind === 'image' || f.path.toLowerCase().endsWith('.svg')) return [bar, el('div', { className: 'pad' }, el('button', { className: 'thumb big', ariaLabel: 'Enlarge', onclick: () => look(f.path) }, el('img', { src, alt: f.path })))];
    if (f.kind === 'video' || f.kind === 'audio') return [bar, el('div', { className: 'pad' }, el(f.kind, { src, controls: true }))];
    if (f.kind === 'pdf') return [bar, el('div', { className: 'stage' }, el('iframe', { title: f.path, src: fileUrl('preview?', f.path) }))];
    if (f.kind !== 'text') return [bar, el('div', { className: 'pad' }, note(`This file can't be shown (${bytes(f.size)}). You can download it.`))];
    if (/\.(md|markdown)$/i.test(f.path)) return [bar, el('div', { className: 'pad' }, markdown(f.text))];
    const code = drawLines(el, f.text.replace(/\n$/, '').split('\n').map((t) => [' ', t.replace(/\r$/, '')]), true);
    if (line) requestAnimationFrame(() => { const row = code.children[line - 1]; row?.classList.add('hunk'); row?.scrollIntoView({ block: 'center' }); });
    return [bar, code];
  });

  const views = { site: () => openSite(), changes: openChanges, files: () => openFiles() };
  for (const b of $('panel-tabs').children) b.addEventListener('click', () => views[b.dataset.view]());
  $('panel-close').addEventListener('click', close);
  $('panel-open').addEventListener('click', () => { if (visible()) close(); else (views[view] ?? views.files)(); });

  return {
    openSite, openFile, openFiles, close, visible,
    // Another chat may mean another project.
    reset() { site = null; dir = null; comments = []; ticket += 1; close(); },
    // Claude finished: show the newest state.
    refresh() {
      if (!visible()) return;
      if (view === 'changes' && !comments.length) openChanges();
      if (view === 'files') openFiles();
      if (view === 'site' && site?.path) openSite();
    },
  };
}
