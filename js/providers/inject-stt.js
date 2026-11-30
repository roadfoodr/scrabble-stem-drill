// SttProvider for testing without a microphone (?stt=inject). Transcripts come from
// window.__drillSay("seating and teasing") in the console or an automated browser.
export class InjectStt {
  constructor() {
    this.label = 'Typed (test)';
    this.onTranscript = null;
    this.onError = null;
    this._paused = false;
  }

  async start() {
    window.__drillSay = (text) => {
      if (this._paused) return 'gated (speaking)';
      this.onTranscript?.({ text, isFinal: true });
      return 'ok';
    };
  }

  setKeyterms() {}
  pause() { this._paused = true; }
  resume() { this._paused = false; }
  stop() { if (window.__drillSay) delete window.__drillSay; }
}
