# Whisper-Wire

Send text between devices over near-ultrasound (~15–19.5 kHz), straight from the browser.
It's built for iPhone (Safari/Chrome) ↔ Mac (Chrome/Safari), but any modern browser with a mic works.

- **One box, two buttons.** Type or paste, then press **Send**. On the other device press **Receive**.
- **Any UTF-8 text**, including emoji and non-Latin scripts. Markdown is detected and rendered automatically.
- **~28 bytes/s** using ggwave's `ULTRASOUND_FASTEST` protocol (multi-tone FSK + Reed–Solomon error correction).
- Text over 140 bytes is sent in chunks (up to ~4.8 KB). If the receiver misses a chunk, press **Send** again: the
  receiver keeps what it already has and fills the gaps.
- Shows the expected time before sending, live progress while sending or receiving, and the actual time taken.

## Run

```bash
nvm use            # Node ≥ 22.12 is needed for wrangler (.nvmrc pins 22.23.5)
npm install
npm run dev        # http://localhost:8787 (the mic works on localhost on the Mac)
npm run deploy     # → https://sound-transmission.<your-subdomain>.workers.dev (open this on the iPhone)
npm test           # offline audio round-trip + markdown/XSS tests
```

The phone needs HTTPS for the mic, which the deployed `workers.dev` URL provides. Nothing else is needed.

## How it works

| File | Role |
|---|---|
| `public/app.js` | UI, framing and chunking, timing, send and receive |
| `public/vendor/ggwave.js` | ggwave v0.4.0 (MIT) with its WASM inline, unmodified |
| `public/mic-worklet.js` | AudioWorklet that streams mic samples to the decoder |
| `public/markdown.js` | Small markdown renderer. Escapes all HTML, allows only http(s)/mailto links, never loads images |
| `public/_headers` | CSP and permissions headers (`unsafe-eval` is needed by ggwave's embind glue) |
| `wrangler.jsonc` | Static-assets-only Worker (no server code) |

Chunk format: `\x1e` + id (2 base36 chars, from a hash of the text) + seq + total + data, ≤ 140 bytes per frame.

The mic is opened with echo cancellation, noise suppression and auto-gain **off**. Otherwise browsers filter out the tones.

## Notes

- Some people, especially under ~30, can faintly hear 15–17 kHz.
- Keep the receiving tab in the foreground. Browsers pause the mic in background tabs.
- Anyone in the room with this page open can receive what you send. Don't send secrets in the clear.
