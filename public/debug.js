/*
 * Hidden diagnostics, loaded only with ?debug.
 *
 * While listening it shows:
 *  - which mic the browser picked and whether it really turned voice processing off
 *  - the AudioContext and track sample rates
 *  - whether the decoder keeps up (blocks per second, decode time) and whether input clips
 *  - a live spectrum with the ultrasound band, and the band's signal-to-noise ratio
 * and can record 6 s of exactly what the decoder receives as a WAV file for offline analysis
 * (node test/analyze-wav.js file.wav).
 */
(function () {
  'use strict';
  var st = window.__st;
  if (!st) return;

  var panel = document.createElement('section');
  panel.className = 'debug';
  var REC_SECONDS = 8;
  panel.innerHTML =
    '<div class="debug-head"><b>Debug</b><span class="debug-actions">' +
      '<button type="button" class="copy" id="dbg-rec" disabled>Record ' + REC_SECONDS + ' s</button>' +
      '<button type="button" class="copy" id="dbg-copy" hidden>Copy report</button>' +
      '<button type="button" class="copy" id="dbg-save" hidden>Save WAV</button>' +
    '</span></div>' +
    '<canvas id="dbg-spec"></canvas>' +
    '<pre id="dbg-info">Press Receive to start. Then press Record here and Send on the other device.</pre>' +
    '<pre id="dbg-report" hidden></pre>';
  document.querySelector('.status').after(panel);
  var info = panel.querySelector('#dbg-info'), cv = panel.querySelector('#dbg-spec'), recBtn = panel.querySelector('#dbg-rec');
  var copyBtn = panel.querySelector('#dbg-copy'), saveBtn = panel.querySelector('#dbg-save'), reportEl = panel.querySelector('#dbg-report');
  var lastInfo = '', lastRecording = null, lastReport = '';

  // The analysis code is shared with test/analyze-wav.js
  var analysisReady = new Promise(function (resolve, reject) {
    if (window.SoundAnalysis) return resolve();
    var s = document.createElement('script');
    s.src = 'analyze.js'; s.onload = resolve; s.onerror = reject;
    document.body.appendChild(s);
  });

  var attached = null;          // the listening object we are attached to
  var analyser = null, freqs = null, settings = {}, label = '';
  var blocks = 0, blocksWindowStart = performance.now(), blocksPerSec = 0;
  var decodeMs = 0, decodeMax = 0, peakAbs = 0, rmsDb = -Infinity, clipped = 0, decoded = 0;
  var floorHist = [], snr = 0, bandPeakHz = 0;
  var rec = null;               // {chunks, need, got}

  window.__stDebug = {
    block: function (f32, ms, ok) {
      blocks++;
      decodeMs = decodeMs * 0.95 + ms * 0.05;
      decodeMax = Math.max(decodeMax * 0.999, ms);
      if (ok) decoded++;
      var sum = 0, pk = 0;
      for (var i = 0; i < f32.length; i++) {
        var v = f32[i], a = v < 0 ? -v : v;
        sum += v * v;
        if (a > pk) pk = a;
        if (a >= 0.99) clipped++;
      }
      peakAbs = Math.max(peakAbs * 0.98, pk);
      rmsDb = 10 * Math.log10(sum / f32.length + 1e-12);
      if (rec) {
        rec.chunks.push(new Float32Array(f32));
        rec.got += f32.length;
        recBtn.textContent = 'Recording… ' + (rec.got / rec.rate).toFixed(1) + ' s';
        if (rec.got >= rec.need) finishRecording();
      }
    }
  };

  function attach(l, ctx) {
    attached = l;
    var track = l.stream.getAudioTracks()[0];
    label = track.label;
    settings = track.getSettings ? track.getSettings() : {};
    analyser = ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    l.src.connect(analyser);
    freqs = new Float32Array(analyser.frequencyBinCount);
    floorHist = []; decoded = 0; clipped = 0; decodeMax = 0;
    recBtn.disabled = false;
  }

  function detach() {
    if (analyser) { try { analyser.disconnect(); } catch (e) {} }
    attached = null; analyser = null; recBtn.disabled = true;
    if (rec) finishRecording();
  }

  // ------------------------------------------------------------------ record
  recBtn.onclick = function () {
    var s = st.state();
    if (!s.listening || rec) return;
    rec = { chunks: [], got: 0, rate: s.ctx.sampleRate, need: Math.round(s.ctx.sampleRate * REC_SECONDS) };
    reportEl.hidden = true; copyBtn.hidden = true; saveBtn.hidden = true;
  };

  function finishRecording() {
    var r = rec; rec = null;
    recBtn.textContent = 'Record ' + REC_SECONDS + ' s';
    if (!r || !r.got) return;
    var n = r.got, data = new Float32Array(n), o = 0;
    r.chunks.forEach(function (c) { data.set(c, o); o += c.length; });
    lastRecording = { data: data, rate: r.rate };
    var snapshot = lastInfo; // the live readings at the moment the recording ended
    reportEl.hidden = false;
    reportEl.textContent = 'Analysing…';
    analysisReady.then(function () {
      return SoundAnalysis.analyze(data, r.rate, decodeRecording);
    }).then(function (report) {
      lastReport = 'Whisper Wire debug report · ' + new Date().toISOString() + '\n' + navigator.userAgent + '\n\n' +
        snapshot + '\n\n' + SoundAnalysis.format(report);
      reportEl.textContent = lastReport;
      reportEl.className = 'debug-report ' + report.kind;
      copyBtn.hidden = false; saveBtn.hidden = false;
    }).catch(function (e) {
      reportEl.textContent = 'Analysis failed: ' + (e && e.message ? e.message : e);
      saveBtn.hidden = false;
    });
  }

  // Decode the recording with a fresh ggwave instance, exactly as the live receiver would
  function decodeRecording(samples, rate) {
    var gg = st.module(), p = gg.getDefaultParameters();
    p.sampleRateInp = rate; p.sampleRateOut = rate;
    p.sampleFormatInp = gg.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    p.sampleFormatOut = gg.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    var inst = gg.init(p), frames = [];
    try {
      for (var i = 0; i + 1024 <= samples.length; i += 1024) {
        var blk = samples.slice(i, i + 1024);
        var res = gg.decode(inst, new Int8Array(blk.buffer));
        if (res && res.length) frames.push({ at: i / rate, text: new TextDecoder().decode(new Uint8Array(res)) });
      }
    } finally {
      gg.free(inst);
    }
    return frames;
  }

  copyBtn.onclick = function () {
    navigator.clipboard.writeText(lastReport).then(function () {
      copyBtn.textContent = 'Copied ✓';
      setTimeout(function () { copyBtn.textContent = 'Copy report'; }, 1500);
    }, function () { copyBtn.textContent = 'Copy failed'; });
  };

  saveBtn.onclick = function () {
    if (!lastRecording) return;
    var url = URL.createObjectURL(wavFloat32(lastRecording.data, lastRecording.rate));
    var a = document.createElement('a');
    var dev = (label || 'mic').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    a.href = url; a.download = 'whisper-' + dev + '-' + lastRecording.rate + 'Hz-' + Date.now() + '.wav';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  };

  // 32-bit float mono WAV (format 3), so nothing is lost
  function wavFloat32(samples, rate) {
    var buf = new ArrayBuffer(44 + samples.length * 4), v = new DataView(buf), p = 0;
    function str(s) { for (var i = 0; i < s.length; i++) v.setUint8(p++, s.charCodeAt(i)); }
    function u32(x) { v.setUint32(p, x, true); p += 4; }
    function u16(x) { v.setUint16(p, x, true); p += 2; }
    str('RIFF'); u32(36 + samples.length * 4); str('WAVE');
    str('fmt '); u32(16); u16(3); u16(1); u32(rate); u32(rate * 4); u16(4); u16(32);
    str('data'); u32(samples.length * 4);
    for (var i = 0; i < samples.length; i++, p += 4) v.setFloat32(p, samples[i], true);
    return new Blob([buf], { type: 'audio/wav' });
  }

  // ------------------------------------------------------------------ render
  function fmtSetting(k) {
    var v = settings[k];
    return v === undefined ? 'n/a' : String(v);
  }

  function frame() {
    var s = st.state();
    if (s.listening && s.listening.stream && s.listening.src && s.listening !== attached) attach(s.listening, s.ctx);
    if (!s.listening && attached) detach();

    var now = performance.now();
    if (now - blocksWindowStart >= 1000) {
      blocksPerSec = blocks * 1000 / (now - blocksWindowStart);
      blocks = 0; blocksWindowStart = now;
    }

    if (analyser && s.ctx) {
      analyser.getFloatFrequencyData(freqs);
      var rate = s.ctx.sampleRate, binHz = rate / 2 / freqs.length, band = st.BAND;
      var lo = Math.floor(band[0] / binHz), hi = Math.min(freqs.length - 1, Math.ceil(band[1] / binHz));
      var bandPeak = -Infinity, sorted = [];
      for (var i = lo; i <= hi; i++) {
        sorted.push(freqs[i]);
        if (freqs[i] > bandPeak) { bandPeak = freqs[i]; bandPeakHz = i * binHz; }
      }
      sorted.sort(function (a, b) { return a - b; });
      var median = sorted[sorted.length >> 1];
      // Noise floor = slow minimum of the band median, so a transmission doesn't raise it
      // (silent frames read -Infinity and would pin the floor there)
      if (isFinite(median)) { floorHist.push(median); if (floorHist.length > 300) floorHist.shift(); }
      var floor = floorHist.length ? Math.min.apply(null, floorHist) : NaN;
      snr = isFinite(bandPeak) && isFinite(floor) ? bandPeak - floor : 0;
      draw(rate, band);

      var expectedBps = rate / 1024;
      var lines = [
        'Mic          ' + (label || '?'),
        'Rates        context ' + rate + ' Hz · track ' + fmtSetting('sampleRate') + ' Hz · channels ' + fmtSetting('channelCount'),
        'Processing   echoCancellation=' + fmtSetting('echoCancellation') + '  noiseSuppression=' + fmtSetting('noiseSuppression') +
          '  autoGainControl=' + fmtSetting('autoGainControl') +
          (settings.voiceIsolation !== undefined ? '  voiceIsolation=' + settings.voiceIsolation : ''),
        'Decoder      ' + blocksPerSec.toFixed(1) + ' blocks/s (expect ' + expectedBps.toFixed(1) + ') · ' +
          decodeMs.toFixed(2) + ' ms avg, ' + decodeMax.toFixed(1) + ' ms max per block (budget ' + (1024 / rate * 1000).toFixed(1) + ' ms)',
        'Input        RMS ' + rmsDb.toFixed(1) + ' dBFS · peak ' + peakAbs.toFixed(3) + (clipped ? ' · CLIPPED ' + clipped + ' samples' : ''),
        'Band         ' + (band[0] / 1000) + '–' + (band[1] / 1000) + ' kHz · peak ' + bandPeak.toFixed(1) + ' dB @ ' +
          Math.round(bandPeakHz) + ' Hz · floor ' + floor.toFixed(1) + ' dB · SNR ' + snr.toFixed(1) + ' dB',
        'Frames       ' + decoded + ' decoded this session',
        '',
        warn(rate, expectedBps)
      ];
      info.textContent = lines.join('\n');
      lastInfo = lines.join('\n');
    }
    requestAnimationFrame(frame);
  }

  function warn(rate, expectedBps) {
    var w = [];
    if (settings.echoCancellation || settings.noiseSuppression || settings.autoGainControl)
      w.push('⚠ The browser kept voice processing on; it can remove or distort the tones.');
    if (blocksPerSec > 0 && blocksPerSec < expectedBps * 0.9)
      w.push('⚠ The decoder is missing audio blocks (the page is too busy).');
    if (clipped) w.push('⚠ Input clipped: move the devices apart or lower the sender volume.');
    if (rate < 40000) w.push('⚠ Sample rate is too low to carry 15–19.5 kHz.');
    else if (rate !== 48000) w.push('⚠ Audio runs at ' + rate + ' Hz, not 48000. ggwave decodes unreliably at other rates (the browser ignored the 48 kHz request).');
    if (!w.length) w.push('No obvious problem. Press Record, then Send on the other device.');
    return w.join('\n');
  }

  function draw(rate, band) {
    var dpr = window.devicePixelRatio || 1;
    if (cv.width !== cv.clientWidth * dpr) { cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr; }
    var g = cv.getContext('2d'), W = cv.width, H = cv.height, nyq = rate / 2;
    var css = getComputedStyle(document.documentElement);
    var x = function (f) { return f / nyq * W; }, dbLo = -140, dbHi = -20;
    var y = function (db) { return H - (Math.max(dbLo, Math.min(dbHi, db)) - dbLo) / (dbHi - dbLo) * H; };
    g.clearRect(0, 0, W, H);
    g.fillStyle = css.getPropertyValue('--accent'); g.globalAlpha = 0.15;
    g.fillRect(x(band[0]), 0, x(band[1]) - x(band[0]), H); g.globalAlpha = 1;
    g.strokeStyle = css.getPropertyValue('--fg'); g.lineWidth = dpr; g.beginPath();
    for (var i = 0; i < freqs.length; i++) {
      var px = x(i * nyq / freqs.length), py = y(freqs[i]);
      i ? g.lineTo(px, py) : g.moveTo(px, py);
    }
    g.stroke();
    g.fillStyle = css.getPropertyValue('--muted'); g.font = (10 * dpr) + 'px ui-monospace, monospace';
    for (var k = 4000; k < nyq; k += 4000) g.fillText((k / 1000) + 'k', x(k) + 2, H - 3);
  }

  requestAnimationFrame(frame);
})();
