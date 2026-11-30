// Gapless PCM playback through the shared AudioContext, with a drained() promise so a
// TtsProvider's speak() can resolve when the audio has actually finished.
import { getAudioContext } from './audio-context.js';

export class AudioPlayback {
  constructor() {
    this._nextPlayTime = 0;
    this._nodes = new Set();
    this._waiters = [];
    this._timer = null;
    this._wallEnd = 0;   // performance.now() by which everything queued should have played
  }

  // samples: Int16Array of mono PCM at `rate` Hz.
  enqueueInt16(samples, rate = 24000) {
    if (!samples.length) return;
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const buffer = ctx.createBuffer(1, samples.length, rate);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    // Small lead on the first chunk so the start isn't clipped.
    const start = Math.max(ctx.currentTime + 0.03, this._nextPlayTime);
    src.start(start);
    this._nextPlayTime = start + buffer.duration;
    this._nodes.add(src);
    src.onended = () => this._nodes.delete(src);
    // Wall-clock backstop, with 1 s of slack for scheduling jitter.
    this._wallEnd = performance.now() + this._clockRemainingMs() + 1000;
    this._schedule();
  }

  _clockRemainingMs() {
    return Math.max(0, (this._nextPlayTime - getAudioContext().currentTime) * 1000);
  }

  // Queued audio still to play. If the AudioContext stalls (suspended mid-reply by a call,
  // Siri or another app), its clock stops and this would never reach zero: drained() would
  // never resolve and the mic gate would stay shut. The wall-clock bound ends the wait.
  get remainingMs() {
    if (performance.now() >= this._wallEnd) return 0;
    return this._clockRemainingMs();
  }

  // Resolves once everything queued so far has played (or flush() is called).
  drained() {
    if (this.remainingMs <= 0) return Promise.resolve();
    return new Promise((resolve) => { this._waiters.push(resolve); this._schedule(); });
  }

  _schedule() {
    if (!this._waiters.length) return;
    clearTimeout(this._timer);
    const ms = this.remainingMs;
    if (ms <= 0) { this._release(); return; }
    this._timer = setTimeout(() => this._schedule(), ms + 20);
  }

  _release() {
    const w = this._waiters; this._waiters = [];
    w.forEach((r) => r());
  }

  flush() {
    for (const n of this._nodes) { try { n.stop(); } catch {} }
    this._nodes.clear();
    this._nextPlayTime = 0;
    this._wallEnd = 0;
    clearTimeout(this._timer);
    this._release();
  }

  get isPlaying() {
    return this.remainingMs > 0;
  }
}
