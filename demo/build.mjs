// Puts the site's real interface and the pretend PC together in demo/dist.
//   node demo/build.mjs && npx serve demo/dist
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

process.chdir(new URL('..', import.meta.url).pathname.replaceAll('%20', ' '));
const out = 'demo/dist';
const swap = (text, pairs) => pairs.reduce((t, [a, b]) => { if (!t.includes(a)) throw new Error(`Not found: ${a}`); return t.replaceAll(a, b); }, text);
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/vendor`, { recursive: true });
for (const [to, from] of Object.entries({ 'xterm.mjs': '@xterm/xterm/lib/xterm.mjs', 'xterm.css': '@xterm/xterm/css/xterm.css', 'addon-fit.mjs': '@xterm/addon-fit/lib/addon-fit.mjs', 'marked.js': 'marked/lib/marked.esm.js', 'purify.js': 'dompurify/dist/purify.es.mjs' })) {
  writeFileSync(`${out}/vendor/${to}`, readFileSync(`node_modules/${from}`, 'utf8').replace(/\n?\/\/# sourceMappingURL=.*\s*$/, '\n'));
}
cpSync('public/icon.svg', `${out}/icon.svg`);
cpSync('public/panel.js', `${out}/panel.js`);
cpSync('demo/demo.js', `${out}/demo.js`);
writeFileSync(`${out}/reading-list.html`, Function(`return ${/const PAGE = (`[\s\S]*?`);\n/.exec(readFileSync('demo/demo.js', 'utf8'))[1]}`)());
cpSync('demo/screen.js', `${out}/screen.js`);
// The artifact viewer can force a theme, which the real site leaves to the device.
const css = readFileSync('public/style.css', 'utf8');
const dark = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}\s*\}/.exec(css);
writeFileSync(`${out}/style.css`, `${css.replace(dark[0], `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {${dark[1]}} }\n:root[data-theme="dark"] {${dark[1]}}`)}
#demo-note { margin: 0; padding: 5px 16px; background: var(--soft); font-size: .88rem; }\n#composer { padding-bottom: 60px; }\n`);
writeFileSync(`${out}/app.js`, swap(readFileSync('public/app.js', 'utf8'), [["'/vendor/novnc/core/rfb.js'", "'./screen.js'"], ["'/vendor/", "'./vendor/"], ["'/panel.js'", "'./panel.js'"], ["'/icon.svg'", "'./icon.svg'"]]));
writeFileSync(`${out}/index.html`, swap(readFileSync('public/index.html', 'utf8'), [
  ['<title>MyAI</title>', '<title>MyAI demo</title>\n<meta name="claude:search" content="A clickable demo of MyAI, a self-hosted web workspace for Claude on a home PC. It has chats with permission prompts and questions, a file manager, a terminal, remote control of the desktop, and fan, light and night mode controls. All data is made up.">'],
  [', viewport-fit=cover', ''],
  ['href="/', 'href="./'], ['src="/icon.svg"', 'src="./icon.svg"'],
  ['<script type="module" src="/app.js"></script>', '<script type="module" src="./demo.js"></script>\n<script type="module" src="./app.js"></script>'],
  ['    <p id="offline"', '    <p id="demo-note">Demo with made-up data. Replies are scripted, and nothing is saved.</p>\n    <p id="offline"'],
]));
console.log(`Built ${out}`);
