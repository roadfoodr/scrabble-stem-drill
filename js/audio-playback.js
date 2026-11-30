// Gapless PCM playback through the shared AudioContext. `isPlaying` covers everything
// queued, not just the chunk that is sounding, so the mic gate can key off it.
import { getAudioContext } from './audio-context.js';

const OUTPUT_RATE = 24000;

function base64ToInt16(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length - (binary.length % 2));
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

export class AudioPlayback {
  constructor() {
    this._nextPlayTime = 0;
    this._nodes = new Set();
  }

  // Gemini Live sends base64 linear16 at 24 kHz.
  enqueue(base64Pcm) {
    this.enqueueInt16(base64ToInt16(base64Pcm), OUTPUT_RATE);
  }

  enqueueInt16(samples, rate = OUTPUT_RATE) {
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
  }

  get remainingMs() {
    return Math.max(0, (this._nextPlayTime - getAudioContext().currentTime) * 1000);
  }

  get isPlaying() {
    return this.remainingMs > 0;
  }

  flush() {
    for (const n of this._nodes) { try { n.stop(); } catch {} }
    this._nodes.clear();
    this._nextPlayTime = 0;
  }

  // The AudioContext is shared and outlives a session; only stop what is queued.
  close() {
    this.flush();
  }
}
