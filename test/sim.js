// Offline end-to-end test: framing → ggwave encode (ULTRASOUND_FASTEST) → quieter + noisy channel →
// decode in 1024-sample blocks (like the mic worklet) → chunk reassembly → resend fills gaps.
// Run: npm test
const path = require('path');
const pub = path.join(__dirname, '..', 'public');

const els = {};
const el = (id) => els[id] || (els[id] = {
  id, value: '', textContent: '', innerHTML: '', className: '', disabled: false, hidden: false, style: {},
  classList: { add() {}, remove() {} }, addEventListener() {}, focus() {}, blur() {},
});
global.window = global;
global.document = { getElementById: el, activeElement: null };
global.navigator = {};
global.isSecureContext = true;
global.requestAnimationFrame = () => 0;
global.cancelAnimationFrame = () => {};
require(path.join(pub, 'markdown.js'));
global.ggwave_factory = require(path.join(pub, 'vendor/ggwave.js'));
require(path.join(pub, 'app.js'));

const T = global.__st;
const SR = 48000;

function channel(frames, dropIdx = -1) {
  const inst = T.instances();
  const parts = [new Float32Array(SR / 4)];
  frames.forEach((f, i) => {
    const w = T.encodeFrame(f);
    parts.push(i === dropIdx ? new Float32Array(w.length) : w);
    parts.push(new Float32Array(Math.round(0.3 * SR)));
  });
  const n = parts.reduce((a, p) => a + p.length, 0), sig = new Float32Array(n);
  let o = 0; for (const p of parts) { sig.set(p, o); o += p.length; }
  for (let i = 0; i < n; i++) sig[i] = sig[i] * 0.4 + (Math.random() - 0.5) * 0.02;
  for (let i = 0; i + 1024 <= n; i += 1024) {
    const blk = sig.slice(i, i + 1024);
    const r = T.module().decode(inst.rx, new Int8Array(blk.buffer));
    if (r && r.length) T.onFrame(new TextDecoder().decode(new Uint8Array(r)));
  }
  return n / SR;
}

(function wait() {
  if (!T.module()) return setTimeout(wait, 20);
  let pass = 0, total = 0;
  const check = (name, ok) => { total++; if (ok) pass++; console.log((ok ? 'PASS ' : 'FAIL ') + name); };

  const md = '# Notes 📝\n\n- **bold** item\n- `code` item\n\n```js\nconsole.log("hi")\n```\n\nनमस्ते दुनिया';
  const cases = ['hello', 'Hello, World! 👋', 'x'.repeat(140), 'y'.repeat(141), md, 'नमस्ते 👋 '.repeat(60) + 'END'];
  for (const t of cases) {
    T.editor.value = '';
    const fr = T.toFrames(t);
    const secs = channel(fr);
    check(`${Buffer.byteLength(t)} B · ${fr.length} frame(s) · ${secs.toFixed(1)} s of audio`, T.editor.value === t);
    check('  every frame ≤ 140 bytes', fr.every(f => Buffer.byteLength(f) <= 140));
  }

  const t2 = 'resend test ✓ '.repeat(40);
  const fr = T.toFrames(t2);
  T.editor.value = '';
  channel(fr, 2);
  check('dropped chunk → not delivered, partial kept', T.editor.value !== t2 && Object.keys(T.partial).length === 1);
  channel(fr);
  check('resend fills the gap', T.editor.value === t2 && Object.keys(T.partial).length === 0);
  check('timing shown', /took .* expected/.test(el('timing').textContent));

  console.log(`\nsim: ${pass}/${total} passed`);
  process.exit(pass === total ? 0 : 1);
})();
