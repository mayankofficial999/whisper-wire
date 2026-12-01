// Analyse a WAV recording (for example one saved from the ?debug view): levels, frequency
// response, the ultrasound band over time, and whether ggwave decodes it. Uses the same analysis
// as the in-app debug view (public/analyze.js).
//   node test/analyze-wav.js recording.wav
const fs = require('fs');
const path = require('path');
const { analyze, format } = require(path.join(__dirname, '..', 'public', 'analyze.js'));

function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let p = 12, fmt = null, data = null;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4), size = b.readUInt32LE(p + 4), body = p + 8;
    if (id === 'fmt ') fmt = { format: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    if (id === 'data') data = b.subarray(body, body + size);
    p = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('missing fmt or data chunk');
  const bytes = fmt.bits / 8, frames = Math.floor(data.length / (bytes * fmt.channels)), out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const o = i * bytes * fmt.channels; // first channel
    if (fmt.format === 3 && fmt.bits === 32) out[i] = data.readFloatLE(o);
    else if (fmt.bits === 16) out[i] = data.readInt16LE(o) / 32768;
    else if (fmt.bits === 24) out[i] = data.readIntLE(o, 3) / 8388608;
    else if (fmt.bits === 32) out[i] = data.readInt32LE(o) / 2147483648;
    else throw new Error(`unsupported WAV: format ${fmt.format}, ${fmt.bits}-bit`);
  }
  return { rate: fmt.rate, samples: out };
}

async function decode(samples, rate) {
  const factory = require(path.join(__dirname, '..', 'public', 'vendor', 'ggwave.js'));
  const gg = await factory({ print() {}, printErr() {} });
  gg.disableLog();
  const p = gg.getDefaultParameters();
  p.sampleRateInp = rate; p.sampleRateOut = rate;
  p.sampleFormatInp = gg.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
  p.sampleFormatOut = gg.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
  const inst = gg.init(p), frames = [];
  for (let i = 0; i + 1024 <= samples.length; i += 1024) {
    const blk = samples.slice(i, i + 1024);
    const r = gg.decode(inst, new Int8Array(blk.buffer));
    if (r && r.length) frames.push({ at: i / rate, text: new TextDecoder().decode(new Uint8Array(r)) });
  }
  gg.free(inst);
  return frames;
}

const file = process.argv[2];
if (!file) { console.error('usage: node test/analyze-wav.js recording.wav'); process.exit(2); }
const { rate, samples } = readWav(file);
analyze(samples, rate, decode)
  .then((r) => console.log(format(r, `File       ${path.basename(file)}`)))
  .catch((e) => { console.error(e.message); process.exit(1); });
