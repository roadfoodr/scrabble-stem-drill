// SttProvider: browser SpeechRecognition (offline fallback). Restarts itself while active.
// The echo gate drops results while paused (the browser recognizer can't be fed silence).
export class WebSpeechStt {
  constructor() {
    this.label = 'Browser speech';
    this.isFallback = true;
    this.onTranscript = null;
    this.onError = null;
    this._rec = null;
    this._active = false;
    this._paused = false;
  }

  static get available() {
    return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  async start() {
    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Rec) throw new Error('SpeechRecognition not supported');
    this._active = true;
    const rec = new Rec();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    rec.onresult = (event) => {
      if (this._paused) return;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const r = event.results[i];
        const text = r[0]?.transcript?.trim();
        if (text) this.onTranscript?.({ text, isFinal: r.isFinal });
      }
    };
    rec.onend = () => { if (this._active) setTimeout(() => { try { rec.start(); } catch {} }, 150); };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this._active = false;
        this.onError?.(new Error(`SpeechRecognition ${e.error}`));
      }
    };
    this._rec = rec;
    try { rec.start(); } catch {}
  }

  setKeyterms() {}
  pause() { this._paused = true; }
  resume() { this._paused = false; }

  stop() {
    this._active = false;
    try { this._rec?.abort(); } catch {}
    this._rec = null;
  }
}
