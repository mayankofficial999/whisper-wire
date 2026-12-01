/*
 * Recording analysis, shared by the ?debug view (browser) and test/analyze-wav.js (Node).
 *
 *   SoundAnalysis.analyze(samples: Float32Array, rate, decode) → Promise<report>
 *   SoundAnalysis.format(report) → plain-text report
 *
 * `decode(samples, rate)` must return a Promise of [{ at, text }] (ggwave frames found).
 */
(function (root) {
  'use strict';

  var BAND = [15000, 19500];
  var N = 4096;

  // Hann-windowed radix-2 FFT → magnitude in dB
  function spectrumDb(frame) {
    var n = frame.length, re = new Float64Array(n), im = new Float64Array(n), i, j, len;
    for (i = 0; i < n; i++) re[i] = frame[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
    for (i = 1, j = 0; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (len = 2; len <= n; len <<= 1) {
      var ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len / 2;
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (var k = 0; k < half; k++) {
          var a = i + k, b = a + half;
          var tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          var nc = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nc;
        }
      }
    }
    var out = new Float64Array(n / 2);
    for (i = 0; i < n / 2; i++) out[i] = 20 * Math.log10(Math.hypot(re[i], im[i]) / (n / 4) + 1e-12);
    return out;
  }

  function maxOf(arr) { var m = -Infinity; for (var i = 0; i < arr.length; i++) if (arr[i] > m) m = arr[i]; return m; }

  function analyze(samples, rate, decode) {
    var s = samples, binHz = rate / N, i, f;

    var sum = 0, peak = 0, clipped = 0;
    for (i = 0; i < s.length; i++) {
      var v = s[i], a = v < 0 ? -v : v;
      sum += v * v; if (a > peak) peak = a; if (a >= 0.99) clipped++;
    }
    var report = {
      rate: rate, seconds: s.length / rate,
      rmsDb: 10 * Math.log10(sum / Math.max(1, s.length) + 1e-12), peak: peak, clipped: clipped,
      response: [], timeline: [], bestRise: 0, frames: [], verdict: '', kind: ''
    };

    var spectra = [];
    for (i = 0; i + N <= s.length; i += N / 2) spectra.push(spectrumDb(s.subarray(i, i + N)));
    if (!spectra.length) { report.kind = 'short'; report.verdict = 'Recording too short to analyse.'; return Promise.resolve(report); }

    // Loudest level per 1 kHz over the whole recording (shows filters as a cliff)
    var top = Math.floor(rate / 2000);
    for (var kk = 0; kk < top; kk++) {
      var lo1 = Math.floor((kk * 1000) / binHz), hi1 = Math.floor(((kk + 1) * 1000) / binHz), m = -Infinity;
      for (f = 0; f < spectra.length; f++) for (i = lo1; i < hi1; i++) if (spectra[f][i] > m) m = spectra[f][i];
      report.response.push(m);
    }

    // Band over time: how far the band's peak stands out from its median, relative to the
    // recording's typical value. Tones rise 20+ dB; noise only a few.
    var lo = Math.floor(BAND[0] / binHz), hi = Math.min(N / 2 - 1, Math.ceil(BAND[1] / binHz));
    var pms = spectra.map(function (sp) {
      var vals = Array.prototype.slice.call(sp.subarray(lo, hi + 1)), pk = -Infinity, pkBin = lo;
      vals.forEach(function (x, idx) { if (x > pk) { pk = x; pkBin = lo + idx; } });
      vals.sort(function (x, y) { return x - y; });
      return { pk: pk, pkBin: pkBin, pm: pk - vals[vals.length >> 1] };
    });
    var baseline = pms.map(function (x) { return x.pm; }).sort(function (x, y) { return x - y; })[pms.length >> 1];
    pms.forEach(function (x) { report.bestRise = Math.max(report.bestRise, x.pm - baseline); });
    var step = Math.max(1, Math.round((0.25 * rate) / (N / 2)));
    for (f = 0; f < pms.length; f += step) {
      report.timeline.push({ t: (f * N) / 2 / rate, peakDb: pms[f].pk, peakHz: Math.round(pms[f].pkBin * binHz), rise: pms[f].pm - baseline });
    }

    var bandMax = maxOf(report.response.slice(Math.floor(BAND[0] / 1000), Math.ceil(BAND[1] / 1000)));
    var lowMax = maxOf(report.response.slice(0, 4));
    report.bandMax = bandMax; report.lowMax = lowMax;
    var filtered = bandMax < -110 || bandMax < lowMax - 60;

    return Promise.resolve(decode(s, rate)).then(function (frames) {
      report.frames = frames || [];
      if (report.frames.length) {
        report.kind = 'decodes';
        report.verdict = 'Decodes fine from the recording. The audio is OK; the problem is live (the decoder falling behind, or timing).';
      } else if (filtered) {
        report.kind = 'filtered';
        report.verdict = 'The high band is cut off (band ' + bandMax.toFixed(0) + ' dB vs ' + lowMax.toFixed(0) + ' dB below 4 kHz): something filters it before the page gets it. ' +
          'Check macOS Mic Mode (Control Center → Mic Mode → Standard or Wide Spectrum), the input device (Bluetooth, Continuity, virtual mics) and the Processing line.';
      } else if (report.bestRise < 12) {
        report.kind = 'quiet';
        report.verdict = 'No tones stand out in the band (best rise ' + report.bestRise.toFixed(1) + ' dB). They are not reaching the mic loudly enough: ' +
          'raise the sender volume, move closer, check the input level, or make sure the other device was sending during the recording.';
      } else if (clipped) {
        report.kind = 'clipped';
        report.verdict = 'The tones are there but the input clipped. Lower the sender volume or move the devices apart.';
      } else {
        report.kind = 'distorted';
        report.verdict = 'Tones stand out (best rise ' + report.bestRise.toFixed(1) + ' dB) but do not decode: they arrive distorted or smeared ' +
          '(voice processing still on, echo, or a resampling problem).';
      }
      return report;
    });
  }

  function pad(s, n) { s = String(s); while (s.length < n) s = ' ' + s; return s; }
  function bar(n) { var out = ''; for (var i = 0; i < n; i++) out += '█'; return out; }

  function format(r, extra) {
    var L = [];
    if (extra) L.push(extra, '');
    L.push('Recording  ' + r.seconds.toFixed(2) + ' s at ' + r.rate + ' Hz · RMS ' + r.rmsDb.toFixed(1) + ' dBFS · peak ' + r.peak.toFixed(3) + (r.clipped ? ' · CLIPPED ' + r.clipped : ''));
    L.push('ggwave     ' + (r.frames.length ? r.frames.length + ' frame(s): ' + r.frames.map(function (f) { return JSON.stringify(f.text.slice(0, 40)); }).join(', ') : 'nothing decoded'));
    L.push('', 'VERDICT', r.verdict, '', 'Loudest level per kHz:');
    r.response.forEach(function (m, k) {
      var inBand = k * 1000 >= BAND[0] - 1000 && k * 1000 < BAND[1] ? ' ◀' : '';
      L.push(pad(k, 2) + '–' + pad(k + 1, 2) + 'k ' + pad(m.toFixed(0), 4) + ' ' + bar(Math.max(0, Math.round(((m + 140) / 120) * 24))) + inBand);
    });
    L.push('', 'Band over time (rise above noise):');
    r.timeline.forEach(function (x) {
      L.push(pad(x.t.toFixed(2), 5) + 's ' + pad(x.peakHz, 5) + ' Hz ' + pad(x.rise.toFixed(1), 5) + ' dB ' + Array(Math.max(0, Math.round(x.rise / 2)) + 1).join('▮'));
    });
    return L.join('\n');
  }

  var api = { analyze: analyze, format: format, spectrumDb: spectrumDb, BAND: BAND };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SoundAnalysis = api;
})(typeof window !== 'undefined' ? window : this);
