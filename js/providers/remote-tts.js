// TtsProvider: server-side TTS through the /tts Pages Function.
//   provider 'deepgram' (Flux, streamed; default voice Elise) or 'gemini' (whole clip, ~2 s).
// Audio is linear16 24 kHz PCM, played gaplessly through the shared AudioContext as it
// arrives. Finished clips are cached in memory, so repeated phrases replay instantly.
import { AudioPlayback } from '../audio-playback.js';

const CACHE_MAX = 200;
const FIRST_BYTE_TIMEOUT_MS = 6000;

export class RemoteTts {
  constructor({ provider = 'deepgram', voice, url = '/tts' } = {}) {
    this.provider = provider;
    this.voice = voice || (provider === 'gemini' ? 'Kore' : 'elise');
    this.label = provider === 'gemini' ? `Gemini ${this.voice}` : `Deepgram ${cap(this.voice)}`;
    this._url = url;
    this._playback = new AudioPlayback();
    this._cache = new Map();
    this._abort = null;
  }

  // onStart fires just before the first audio is scheduled (the controller closes the mic
  // gate then, not while the request is still in flight).
  get supportsOnStart() { return true; }

  async speak(text, { onStart } = {}) {
    const key = text.trim();
    const hit = this._cache.get(key);
    if (hit) {
      this._cache.delete(key); this._cache.set(key, hit);   // LRU bump
      onStart?.();
      this._playback.enqueueInt16(hit, 24000);
      return this._playback.drained();
    }

    const abort = new AbortController();
    this._abort = abort;
    const timer = setTimeout(() => abort.abort(new Error('TTS timeout')), FIRST_BYTE_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(this._url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: key, provider: this.provider, voice: this.voice }),
        signal: abort.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok || !res.body) throw new Error(`TTS HTTP ${res.status}`);

    const parts = [];
    let carry = null;       // odd trailing byte from the previous chunk
    let first = true;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let bytes = value;
        if (carry) { const b = new Uint8Array(bytes.length + 1); b[0] = carry; b.set(bytes, 1); bytes = b; carry = null; }
        if (first) {
          first = false;
          if (bytes.length >= 44 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) bytes = bytes.subarray(44);
        }
        if (bytes.length % 2) { carry = bytes[bytes.length - 1]; bytes = bytes.subarray(0, bytes.length - 1); }
        if (!bytes.length) continue;
        const samples = new Int16Array(bytes.slice().buffer);
        if (!parts.length) onStart?.();
        parts.push(samples);
        this._playback.enqueueInt16(samples, 24000);
      }
    } catch (err) {
      if (abort.signal.aborted) return;  // cancelled
      throw err;
    } finally {
      if (this._abort === abort) this._abort = null;
    }
    if (!parts.length) throw new Error('TTS returned no audio');
    this._remember(key, parts);
    return this._playback.drained();
  }

  _remember(key, parts) {
    const n = parts.reduce((a, p) => a + p.length, 0);
    const all = new Int16Array(n);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    this._cache.set(key, all);
    while (this._cache.size > CACHE_MAX) this._cache.delete(this._cache.keys().next().value);
  }

  // Warm the cache without playing (e.g., the next prompt).
  async prefetch(text) {
    const key = text.trim();
    if (this._cache.has(key)) return;
    try {
      const res = await fetch(this._url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: key, provider: this.provider, voice: this.voice }),
      });
      if (!res.ok) return;
      let bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length >= 44 && bytes[0] === 0x52 && bytes[1] === 0x49) bytes = bytes.subarray(44);
      if (bytes.length % 2) bytes = bytes.subarray(0, bytes.length - 1);
      this._remember(key, [new Int16Array(bytes.slice().buffer)]);
    } catch {}
  }

  cancel() {
    this._abort?.abort();
    this._abort = null;
    this._playback.flush();
  }
}

function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
