// Mic -> 16 kHz mono linear16 chunks (80 ms by default, as Deepgram Flux recommends).
// Uses the shared AudioContext at the device's native rate and resamples in the worklet
// with a box-filter average, so 48 kHz -> 16 kHz doesn't alias.
import { getAudioContext } from './audio-context.js';

const TARGET_RATE = 16000;

const WORKLET_CODE = `
class PCMProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this._ratio = sampleRate / o.targetRate;   // input samples per output sample
    this._chunk = o.chunkSize;
    this._out = new Int16Array(this._chunk);
    this._n = 0;
    this._pos = 0;      // fractional position of the next output sample, in input samples
    this._acc = 0;
    this._cnt = 0;
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      this._acc += input[i];
      this._cnt++;
      this._pos += 1;
      if (this._pos >= this._ratio) {
        this._pos -= this._ratio;
        const v = this._acc / this._cnt;
        this._acc = 0; this._cnt = 0;
        this._out[this._n++] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
        if (this._n === this._chunk) {
          this.port.postMessage(this._out.buffer, [this._out.buffer]);
          this._out = new Int16Array(this._chunk);
          this._n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm16-processor', PCMProcessor);
`;

let workletLoaded = null;

export class AudioCapture {
  constructor({ chunkMs = 80 } = {}) {
    this.sampleRate = TARGET_RATE;
    this.chunkSamples = Math.round(TARGET_RATE * chunkMs / 1000);
    this.onChunk = null;   // (ArrayBuffer of Int16 PCM) => void
    this._stream = null;
    this._source = null;
    this._node = null;
    this._sink = null;
  }

  async start() {
    this._stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    if (!workletLoaded) {
      const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
      workletLoaded = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    }
    await workletLoaded;

    this._source = ctx.createMediaStreamSource(this._stream);
    this._node = new AudioWorkletNode(ctx, 'pcm16-processor', {
      processorOptions: { targetRate: TARGET_RATE, chunkSize: this.chunkSamples },
    });
    this._node.port.onmessage = (e) => this.onChunk?.(e.data);
    // The worklet writes no output; a muted sink keeps it pulled on every browser.
    this._sink = ctx.createGain();
    this._sink.gain.value = 0;
    this._source.connect(this._node);
    this._node.connect(this._sink);
    this._sink.connect(ctx.destination);
  }

  stop() {
    try { this._source?.disconnect(); } catch {}
    try { this._node?.disconnect(); } catch {}
    try { this._sink?.disconnect(); } catch {}
    if (this._node) this._node.port.onmessage = null;
    this._stream?.getTracks().forEach((t) => t.stop());
    this._stream = this._source = this._node = this._sink = null;
  }
}
