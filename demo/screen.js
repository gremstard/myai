// Stands in for the screen viewer: a drawing of an Xfce desktop you can click.
export default class extends EventTarget {
  constructor(target) {
    super();
    this.canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720, tabIndex: 0 });
    this.canvas.setAttribute('aria-label', 'Pretend desktop');
    this.canvas.style.cssText = 'display:block;margin:auto;outline:none;touch-action:none';
    target.replaceChildren(this.canvas);
    this.lines = ['Pretend desktop. Click here and type.', '']; this.at = [250, 130]; this.open = true; this.menu = false;
    this.canvas.onpointerdown = (e) => this.down(e);
    this.canvas.onpointermove = (e) => { if (this.drag) { const [x, y] = this.point(e); this.at = [x - this.drag[0], y - this.drag[1]]; this.draw(); } };
    this.canvas.onpointerup = () => { this.drag = null; };
    this.canvas.onkeydown = (e) => { const k = { Enter: 0xff0d, Backspace: 0xff08 }[e.key] ?? (e.key.length === 1 ? e.key.charCodeAt(0) : 0); if (k) { e.preventDefault(); if (!this.viewOnly) this.sendKey(k); } };
    this.timer = setInterval(() => this.draw(), 1000);
    setTimeout(() => { this.draw(); this.dispatchEvent(new CustomEvent('connect')); }, 400);
  }
  set scaleViewport(fit) { this.canvas.style.maxWidth = this.canvas.style.maxHeight = fit ? '100%' : 'none'; }
  focus() { this.canvas.focus({ preventScroll: true }); }
  disconnect() { clearInterval(this.timer); this.canvas.remove(); }
  point(e) { const r = this.canvas.getBoundingClientRect(); return [(e.clientX - r.left) * 1280 / r.width, (e.clientY - r.top) * 720 / r.height]; }
  sendKey(k) {
    if (!this.open) return;
    const last = this.lines.length - 1;
    if (k === 0xff0d) this.lines.push(''); else if (k === 0xff08) this.lines[last] = this.lines[last].slice(0, -1); else if (k < 0xff00) this.lines[last] += String.fromCharCode(k);
    this.lines = this.lines.slice(-13); this.draw();
  }
  down(e) {
    this.focus();
    if (this.viewOnly) return;
    const [x, y] = this.point(e), [wx, wy] = this.at;
    if (y < 30 && x < 130) this.menu = !this.menu;
    else if (this.menu && x < 230 && y < 170) { this.menu = false; this.open = true; }
    else if (this.open && x > wx + 630 && x < wx + 670 && y > wy && y < wy + 34) this.open = false;
    else if (this.open && x > wx && x < wx + 670 && y > wy && y < wy + 34) this.drag = [x - wx, y - wy];
    else { this.menu = false; if (x < 130 && y > 60 && y < 160) this.open = true; }
    this.draw();
  }
  draw() {
    const g = this.canvas.getContext('2d'), text = (s, x, y, font = '15px system-ui', fill = '#fff') => { g.font = font; g.fillStyle = fill; g.fillText(s, x, y); };
    const sky = g.createLinearGradient(0, 0, 1280, 720); sky.addColorStop(0, '#1d5c7a'); sky.addColorStop(1, '#123247');
    g.fillStyle = sky; g.fillRect(0, 0, 1280, 720);
    g.fillStyle = '#ffffff12'; g.beginPath(); g.moveTo(0, 600); g.quadraticCurveTo(420, 380, 800, 560); g.quadraticCurveTo(1050, 670, 1280, 480); g.lineTo(1280, 720); g.lineTo(0, 720); g.fill();
    [['Terminal', '#20262b'], ['Files', '#d8a13f'], ['Trash', '#8d9aa3']].forEach(([name, fill], i) => { g.fillStyle = fill; g.fillRect(44, 66 + i * 110, 52, 44); text(name, 70 - name.length * 3.6, 132 + i * 110); });
    g.fillStyle = '#1b1f23'; g.fillRect(0, 0, 1280, 30); text('Applications', 14, 21);
    text(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), 1200, 21);
    if (this.open) {
      const [x, y] = this.at;
      g.fillStyle = '#0006'; g.fillRect(x + 6, y + 8, 670, 380); g.fillStyle = '#d9dcdf'; g.fillRect(x, y, 670, 34); g.fillStyle = '#14181b'; g.fillRect(x, y + 34, 670, 346);
      text('Terminal - sam@myai', x + 14, y + 23, '600 15px system-ui', '#22282c'); text('✕', x + 642, y + 23, '16px system-ui', '#22282c');
      this.lines.forEach((l, i) => text((i ? 'sam@myai:~$ ' : '') + l + (i === this.lines.length - 1 && i ? '▏' : ''), x + 14, y + 62 + i * 24, '16px ui-monospace, monospace', '#cfe8d8'));
    }
    if (this.menu) { g.fillStyle = '#f2f3f4'; g.fillRect(0, 30, 230, 140); ['Terminal', 'File Manager', 'Web Browser', 'Settings'].forEach((s, i) => text(s, 18, 58 + i * 32, '16px system-ui', '#22282c')); }
  }
}
