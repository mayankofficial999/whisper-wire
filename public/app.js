/*
 * Sound Transmission: send UTF-8 text between devices over near-ultrasound.
 *
 * ggwave (MIT, Georgi Gerganov) does the modulation: multi-tone FSK with Reed–Solomon error correction,
 * using the ULTRASOUND_FASTEST protocol (~15–19.5 kHz, ~28 bytes/s).
 * One ggwave frame holds at most 140 bytes, so longer text is split into chunks:
 *   "\x1e" + id(2, base36) + seq(1, base36) + total(1, base36) + data
 * The id comes from a hash of the text, so pressing Send again fills in chunks the receiver missed.
 */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };

  var PROTOCOL = 'GGWAVE_PROTOCOL_ULTRASOUND_FASTEST';
  var BAND = [15000, 19500];
  var VOLUME = 50;              // ggwave's 1–100 scale
  var MAX_FRAME = 140;          // bytes per ggwave frame
  var CHUNK_MARK = '\x1e';
  var HDR_LEN = 5;
  var MAX_CHUNKS = 36;          // seq/total are a single base36 digit
  var GAP = 0.3;                // seconds of silence between chunks
  var LEFTOVER_MS = 30000;      // ignore repeat chunks of a just-completed message for this long

  var gg = null, ctx = null, txInst = null, rxInst = null, instRate = 0;
  var enc = new TextEncoder();
  var editor = $('editor'), view = $('view');

  // ================================================================ text box
  // Edit as plain text. When the box loses focus and the content looks like markdown, show it rendered.
  // Tap the rendered view to edit again.
  function setText(text) {
    editor.value = text;
    refreshView();
  }
  function refreshView() {
    var text = editor.value;
    var rendered = document.activeElement !== editor && text.trim() && Markdown.looksLikeMarkdown(text);
    if (rendered) view.innerHTML = Markdown.render(text);
    view.hidden = !rendered;
    editor.hidden = !!rendered;
  }
  editor.addEventListener('blur', refreshView);
  editor.addEventListener('input', updateEstimate);
  view.addEventListener('click', function (e) {
    if (e.target.closest('a')) return; // let links open
    view.hidden = true; editor.hidden = false; editor.focus();
  });

  $('copy').onclick = function () {
    var b = $('copy');
    navigator.clipboard.writeText(editor.value).then(function () {
      b.textContent = 'Copied'; b.classList.add('done');
    }, function () {
      b.textContent = 'Failed';
    }).then(function () {
      setTimeout(function () { b.textContent = 'Copy'; b.classList.remove('done'); }, 1400);
    });
  };

  // ================================================================== status
  function status(text, kind) {
    var s = $('status');
    s.textContent = text; s.className = kind || '';
  }
  function timing(text) { $('timing').textContent = text || ''; }
  function fmt(sec) {
    if (!isFinite(sec)) return '–';
    if (sec < 60) return sec.toFixed(1) + ' s';
    return Math.floor(sec / 60) + ' m ' + Math.round(sec % 60) + ' s';
  }
  function bytes(n) { return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB'; }

  // =================================================================== audio
  // Always run audio at 48 kHz. By default an AudioContext follows the output device, which on some
  // Macs is 44.1 kHz; the mic (48 kHz) is then resampled to 44.1 kHz, and ggwave v0.4.0 can't
  // reliably decode 44.1 kHz input (its internal resampling smears the tones). At 48 kHz the mic
  // needs no resampling and the browser converts playback for the output device itself.
  var RATE = 48000;
  function audio() {
    if (!ctx) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      try { ctx = new Ctx({ sampleRate: RATE }); } catch (e) { ctx = new Ctx(); }
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  // iOS: "playback" plays even with the silent switch on; "play-and-record" is needed for the mic.
  function audioSession(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) {}
  }

  function instances() {
    var rate = ctx ? ctx.sampleRate : 48000;
    if (txInst === null || instRate !== rate) {
      if (txInst !== null) { gg.free(txInst); gg.free(rxInst); }
      var p = gg.getDefaultParameters();
      p.sampleRateInp = rate; p.sampleRateOut = rate;
      p.sampleFormatInp = gg.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
      p.sampleFormatOut = gg.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
      txInst = gg.init(p); rxInst = gg.init(p); instRate = rate;
      airCache = {};
    }
    return { tx: txInst, rx: rxInst, rate: rate };
  }

  function encodeFrame(frame) {
    var view = gg.encode(instances().tx, frame, gg.ProtocolId[PROTOCOL], VOLUME);
    var b = new Int8Array(view); // copy: the view points into WASM memory that the next call reuses
    return new Float32Array(b.buffer);
  }

  // Airtime of a frame depends only on its byte length, so cache by length.
  var airCache = {};
  function airtime(frame) {
    var n = enc.encode(frame).length;
    if (!(n in airCache)) airCache[n] = encodeFrame(frame).length / instances().rate;
    return airCache[n];
  }

  // ================================================================= framing
  function byteLen(s) { return enc.encode(s).length; }

  function textId(text) {
    var h = 0x811c9dc5, b = enc.encode(text);
    for (var i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 16777619) >>> 0; }
    return ('0' + (h % 1296).toString(36)).slice(-2);
  }

  function toFrames(text) {
    if (byteLen(text) <= MAX_FRAME && text[0] !== CHUNK_MARK) return [text];
    var room = MAX_FRAME - HDR_LEN, parts = [], cur = '', curLen = 0;
    Array.from(text).forEach(function (ch) {   // never split inside a character
      var n = byteLen(ch);
      if (curLen + n > room) { parts.push(cur); cur = ''; curLen = 0; }
      cur += ch; curLen += n;
    });
    if (cur) parts.push(cur);
    if (parts.length > MAX_CHUNKS) return null;
    var id = textId(text);
    return parts.map(function (p, i) { return CHUNK_MARK + id + i.toString(36) + parts.length.toString(36) + p; });
  }

  function totalAirtime(frames) {
    var t = 0;
    frames.forEach(function (f) { t += airtime(f); });
    return t + GAP * (frames.length - 1);
  }

  // ================================================================ estimate
  var estTimer = 0;
  function updateEstimate() {
    if (sending || listening) return;
    clearTimeout(estTimer);
    estTimer = setTimeout(function () {
      var text = editor.value;
      if (!text || !gg) { timing(''); return; }
      var frames = toFrames(text);
      if (!frames) { status('Too long: the limit is about ' + bytes(MAX_CHUNKS * (MAX_FRAME - HDR_LEN)), 'err'); timing(''); return; }
      status(bytes(byteLen(text)) + (frames.length > 1 ? ' · ' + frames.length + ' chunks' : ''));
      timing('~' + fmt(totalAirtime(frames)) + ' to send');
    }, 120);
  }

  // ==================================================================== send
  var sending = null; // {sources, start, expected, frames, timer}

  $('send').onclick = function () {
    if (sending) return stopSending('Stopped');
    var text = editor.value;
    if (!text) { status('Type something to send first', 'err'); return; }
    var frames = toFrames(text);
    if (!frames) { status('Too long to send', 'err'); return; }
    if (listening) stopListening();

    audioSession('playback');
    var c = audio();
    var t0 = c.currentTime + 0.1, t = t0;
    var ends = [];
    var sources = frames.map(function (f) {
      var wav = encodeFrame(f);
      var buf = c.createBuffer(1, wav.length, c.sampleRate);
      buf.getChannelData(0).set(wav);
      var src = c.createBufferSource();
      src.buffer = buf; src.connect(c.destination); src.start(t);
      t += buf.duration;
      ends.push(t - t0);
      t += GAP;
      return src;
    });
    var expected = t - GAP - t0;
    sources[sources.length - 1].onended = function () { if (sending) stopSending('done'); };

    sending = { sources: sources, start: performance.now() + 100, expected: expected, frames: frames, size: byteLen(text) };
    sending.timer = setInterval(function () {
      var el = Math.max(0, (performance.now() - sending.start) / 1000);
      var k = ends.filter(function (e) { return e <= el; }).length;
      status('Sending ' + bytes(sending.size) + (frames.length > 1 ? ' · chunk ' + Math.min(k + 1, frames.length) + '/' + frames.length : ''));
      timing(fmt(el) + ' / ~' + fmt(expected));
    }, 100);
    $('send').textContent = 'Stop'; $('send').classList.add('active');
  };

  function stopSending(why) {
    if (!sending) return;
    var s = sending; sending = null;
    clearInterval(s.timer);
    s.sources.forEach(function (src) { try { src.onended = null; src.stop(); } catch (e) {} });
    $('send').textContent = 'Send'; $('send').classList.remove('active');
    var took = (performance.now() - s.start) / 1000;
    if (why === 'done') {
      status('Sent ' + bytes(s.size) + (s.frames.length > 1 ? ' in ' + s.frames.length + ' chunks. Missed some? Send again to fill gaps.' : ''), 'ok');
      timing('took ' + fmt(took) + ' · expected ~' + fmt(s.expected));
    } else {
      status(why || 'Stopped'); timing('');
    }
  }

  // ================================================================= receive
  var listening = null; // {stream, src, tap, analyser, mute, raf}
  var partial = {};     // id → {total, parts, first, t}
  var done = {};        // id → last time a chunk of a completed message was seen
  var progressTimer = 0;

  $('recv').onclick = function () { listening ? stopListening() : startListening(); };

  function startListening() {
    if (!window.isSecureContext || !navigator.mediaDevices) {
      status('The microphone needs HTTPS', 'err'); return;
    }
    if (sending) stopSending('Stopped');
    audioSession('play-and-record');
    var c = audio();
    listening = {};
    $('recv').textContent = 'Stop'; $('recv').classList.add('active');
    status('Asking for the microphone…'); timing('');

    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
    }).then(function (stream) {
      if (!listening) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      listening.stream = stream;
      listening.src = c.createMediaStreamSource(stream);
      listening.analyser = c.createAnalyser();
      listening.analyser.fftSize = 2048; listening.analyser.smoothingTimeConstant = 0.6;
      listening.src.connect(listening.analyser);
      listening.mute = c.createGain(); listening.mute.gain.value = 0;
      listening.mute.connect(c.destination); // WebKit only runs nodes that reach the destination
      return attachTap(c);
    }).then(function () {
      if (!listening) return;
      status('Listening…'); timing('');
      $('meter').hidden = false;
      meter();
    }).catch(function (e) {
      stopListening();
      status(e.name === 'NotAllowedError' ? 'Microphone permission denied' : 'Mic error: ' + e.message, 'err');
    });
  }

  function attachTap(c) {
    var onBlock = function (f32) {
      var t0 = performance.now();
      var r = gg.decode(instances().rx, new Int8Array(f32.buffer, f32.byteOffset, f32.byteLength));
      if (window.__stDebug) window.__stDebug.block(f32, performance.now() - t0, !!(r && r.length));
      if (r && r.length) onFrame(new TextDecoder().decode(new Uint8Array(r)));
    };
    if (c.audioWorklet && window.AudioWorkletNode) {
      return c.audioWorklet.addModule('mic-worklet.js').then(function () {
        if (!listening) return;
        listening.tap = new AudioWorkletNode(c, 'mic-tap', { processorOptions: { blockSize: 1024 } });
        listening.tap.port.onmessage = function (e) { onBlock(e.data); };
        listening.src.connect(listening.tap); listening.tap.connect(listening.mute);
      });
    }
    listening.tap = c.createScriptProcessor(1024, 1, 1);
    listening.tap.onaudioprocess = function (e) { onBlock(new Float32Array(e.inputBuffer.getChannelData(0))); };
    listening.src.connect(listening.tap); listening.tap.connect(listening.mute);
    return Promise.resolve();
  }

  function stopListening() {
    if (!listening) return;
    var l = listening; listening = null;
    if (l.stream) l.stream.getTracks().forEach(function (t) { t.stop(); });
    ['src', 'tap', 'analyser', 'mute'].forEach(function (k) { if (l[k]) l[k].disconnect(); });
    if (l.tap && l.tap.port) l.tap.port.onmessage = null;
    cancelAnimationFrame(l.raf);
    clearInterval(progressTimer);
    $('meter').hidden = true;
    $('recv').textContent = 'Receive'; $('recv').classList.remove('active');
    status('Ready'); timing('');
  }

  // Signal-strength bar for the ultrasound band (how loud it is above the quietest part of the band).
  function meter() {
    if (!listening || !listening.analyser) return;
    var a = listening.analyser, f = new Float32Array(a.frequencyBinCount);
    a.getFloatFrequencyData(f);
    var binHz = ctx.sampleRate / 2 / f.length, peak = -Infinity, floor = Infinity;
    for (var i = Math.floor(BAND[0] / binHz); i <= Math.ceil(BAND[1] / binHz) && i < f.length; i++) {
      if (f[i] > peak) peak = f[i];
      if (f[i] < floor) floor = f[i];
    }
    var snr = Math.max(0, Math.min(1, (peak - floor) / 50));
    $('meter-fill').style.width = (snr * 100).toFixed(0) + '%';
    listening.raf = requestAnimationFrame(meter);
  }

  function onFrame(text) {
    var now = performance.now();
    var air = airtime(text);
    if (text[0] !== CHUNK_MARK || text.length < HDR_LEN) {
      // Single frame: it started playing `air` seconds ago.
      deliver(text, air, air, 1);
      return;
    }
    var id = text.substr(1, 2), seq = parseInt(text[3], 36), total = parseInt(text[4], 36);
    if (!(seq >= 0 && total > 0 && seq < total)) return;
    if (done[id] && Date.now() - done[id] < LEFTOVER_MS) { done[id] = Date.now(); return; }

    var m = partial[id];
    if (!m || m.total !== total) {
      m = partial[id] = { total: total, parts: {}, first: now - air * 1000, fullAir: air };
    }
    m.parts[seq] = text.slice(HDR_LEN);
    m.t = now;
    m.fullAir = Math.max(m.fullAir, air);

    var have = Object.keys(m.parts).length;
    if (have === total) {
      var out = '';
      for (var i = 0; i < total; i++) out += m.parts[i];
      delete partial[id];
      done[id] = Date.now();
      clearInterval(progressTimer);
      deliver(out, (now - m.first) / 1000, total * m.fullAir + GAP * (total - 1), total);
      return;
    }

    // Show the text received so far (the in-order prefix) while the rest arrives.
    var prefix = '';
    for (var k = 0; k < total && (k in m.parts); k++) prefix += m.parts[k];
    if (prefix) setText(prefix + (k < total ? '\n\n…' : ''));
    showProgress(m);
    clearInterval(progressTimer);
    progressTimer = setInterval(function () { if (partial[id]) showProgress(m); else clearInterval(progressTimer); }, 200);
  }

  function showProgress(m) {
    var have = Object.keys(m.parts).length;
    var expected = m.total * m.fullAir + GAP * (m.total - 1);
    var el = (performance.now() - m.first) / 1000;
    var missing = [];
    for (var i = 0; i < m.total; i++) if (!(i in m.parts)) missing.push(i + 1);
    var behind = el > expected + 2; // past the expected end: the sender has finished, so these were missed
    status('Receiving · chunk ' + have + '/' + m.total + (behind && missing.length ? ' · missing ' + missing.join(', ') + ' (ask the sender to send again)' : ''));
    timing(fmt(el) + ' / ~' + fmt(expected));
  }

  function deliver(text, took, expected, chunks) {
    if (document.activeElement === editor) editor.blur();
    setText(text);
    status('Received ' + bytes(byteLen(text)) + (chunks > 1 ? ' in ' + chunks + ' chunks' : '') + ' · still listening', 'ok');
    timing('took ' + fmt(took) + ' · expected ~' + fmt(expected));
  }

  // Forget unfinished messages after 2 minutes.
  setInterval(function () {
    var now = performance.now();
    Object.keys(partial).forEach(function (id) { if (now - partial[id].t > 120000) delete partial[id]; });
  }, 10000);

  // ==================================================================== boot
  var loadFailed = function (e) { if (!gg) status('Could not load the audio engine' + (e && e.message ? ': ' + e.message : ''), 'err'); };
  try {
    ggwave_factory({ print: function () {}, printErr: function () {} }).then(function (mod) {
      gg = mod;
      gg.disableLog();
      $('send').disabled = false; $('recv').disabled = false;
      updateEstimate();
    }).catch(loadFailed);
  } catch (e) { loadFailed(e); }
  // Some failures (such as a CSP eval block inside the WASM glue) throw outside the promise.
  setTimeout(function () { loadFailed(); }, 8000);

  if (!window.isSecureContext) status('Open this page over HTTPS to use the microphone', 'err');

  // Hidden diagnostics: add ?debug to the URL.
  if (/[?&]debug\b/.test((window.location && window.location.search) || '')) {
    var dbg = document.createElement('script');
    dbg.src = 'debug.js';
    document.body.appendChild(dbg);
  }

  // Test hook for test/sim.js (Node). Harmless in the browser.
  window.__st = { toFrames: toFrames, onFrame: onFrame, encodeFrame: encodeFrame, instances: instances,
                  airtime: airtime, module: function () { return gg; }, partial: partial, editor: editor,
                  state: function () { return { listening: listening, ctx: ctx }; }, BAND: BAND };
})();
