// SttProvider: Deepgram streaming STT through the /stt Pages Function (which adds the key).
//   model 'flux'  -> /v2/listen flux-general-en, turn events (EndOfTurn = final)
//   model 'nova3' -> /v1/listen nova-3, finals accumulated until speech_final / UtteranceEnd
// Echo gate: pause() keeps the socket alive but sends digital silence instead of mic audio
// (Flux has no KeepAlive message, and silence keeps its turn state machine sane).
import { AudioCapture } from '../audio-capture.js';

export class DeepgramStt {
  constructor({ model = 'nova3', url = null, endpointing = null } = {}) {
    this.model = model;
    this._endpointing = endpointing;
    this.label = model === 'nova3' ? 'Deepgram Nova-3' : 'Deepgram Flux';
    this._url = url || `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/stt`;
    this.onTranscript = null;
    this.onSpeechStart = null;   // () => void, as soon as the player starts talking
    this.onError = null;
    this._ws = null;
    this._capture = null;
    this._paused = false;
    this._stopped = false;
    this._keyterms = [];
    this._novaParts = [];
    this._reconnects = 0;
  }

  async start({ keyterms = [] } = {}) {
    this._stopped = false;
    this._keyterms = keyterms;
    this._capture = new AudioCapture({ chunkMs: 80 });
    this._silence = new ArrayBuffer(this._capture.chunkSamples * 2);
    this._capture.onChunk = (buf) => this._send(this._paused ? this._silence : buf);
    await this._connect();
    await this._capture.start();
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const q = new URLSearchParams({ model: this.model });
      if (this._endpointing) q.set('endpointing', this._endpointing);
      for (const k of this._keyterms) q.append('keyterm', k);
      const ws = new WebSocket(`${this._url}?${q}`);
      ws.binaryType = 'arraybuffer';
      this._ws = ws;
      let opened = false;
      const timer = setTimeout(() => { if (!opened) { try { ws.close(); } catch {} reject(new Error('STT connect timeout')); } }, 8000);
      ws.onopen = () => { opened = true; clearTimeout(timer); this._reconnects = 0; resolve(); };
      ws.onmessage = (e) => this._onMessage(e.data);
      ws.onerror = () => { if (!opened) { clearTimeout(timer); reject(new Error('STT connect failed')); } };
      ws.onclose = (e) => {
        if (!opened || this._stopped || ws !== this._ws) return;
        console.warn('[stt] closed', e.code, e.reason);
        this._reconnect();
      };
    });
  }

  async _reconnect() {
    if (this._reconnects++ >= 2) { this.onError?.(new Error('STT connection lost')); return; }
    try { await this._connect(); }
    catch (err) { this.onError?.(err); }
  }

  _send(data) {
    if (this._ws?.readyState === WebSocket.OPEN) this._ws.send(data);
  }

  _onMessage(data) {
    let m;
    try { m = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    if (m.type === 'SpeechStarted') {
      this.onSpeechStart?.();
    } else if (m.type === 'TurnInfo') {
      if (m.event === 'StartOfTurn') this.onSpeechStart?.();
      const text = (m.transcript || '').trim();
      if (m.event === 'EndOfTurn') { if (text) this.onTranscript?.({ text, isFinal: true }); }
      else if (text) this.onTranscript?.({ text, isFinal: false });
    } else if (m.type === 'Results') {
      const text = (m.channel?.alternatives?.[0]?.transcript || '').trim();
      if (m.is_final && text) this._novaParts.push(text);
      if (!m.is_final && text) this.onTranscript?.({ text: [...this._novaParts, text].join(' '), isFinal: false });
      if (m.speech_final) this._flushNova();
    } else if (m.type === 'UtteranceEnd') {
      this._flushNova();
    } else if (m.type === 'Error' || m.type === 'FatalError') {
      console.warn('[stt] server error', m);
    }
  }

  _flushNova() {
    if (!this._novaParts.length) return;
    const text = this._novaParts.join(' ');
    this._novaParts = [];
    this.onTranscript?.({ text, isFinal: true });
  }

  setKeyterms(keyterms) {
    this._keyterms = keyterms;
    this._send(JSON.stringify({ type: 'Configure', keyterms }));
  }

  pause() { this._paused = true; }
  resume() { this._paused = false; }

  stop() {
    this._stopped = true;
    this._capture?.stop();
    this._capture = null;
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' })); } catch {}
      setTimeout(() => { try { ws.close(); } catch {} }, 300);
    }
  }
}
