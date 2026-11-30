// TtsProvider: browser speechSynthesis (offline fallback). speak() resolves when the
// utterance ends.
export class WebSpeechTts {
  constructor() {
    this.label = 'Browser voice';
    this.isFallback = true;
    this._voice = null;
    if (typeof speechSynthesis !== 'undefined') {
      this._voice = pickVoice();
      speechSynthesis.addEventListener?.('voiceschanged', () => { this._voice = pickVoice(); });
    }
  }

  get supportsOnStart() { return true; }

  speak(text, { onStart } = {}) {
    if (typeof speechSynthesis === 'undefined' || !text) return Promise.resolve();
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      u.onstart = () => onStart?.();
      if (this._voice) u.voice = this._voice;
      u.rate = 1.0;
      // Some engines never fire onend for long text; resolve on a generous estimate too.
      const guard = setTimeout(resolve, 1500 + text.length * 90);
      u.onend = u.onerror = () => { clearTimeout(guard); resolve(); };
      try { speechSynthesis.speak(u); } catch { clearTimeout(guard); resolve(); }
    });
  }

  cancel() {
    try { speechSynthesis.cancel(); } catch {}
  }
}

function pickVoice() {
  const voices = speechSynthesis.getVoices?.() || [];
  return voices.find((v) => /en-US/i.test(v.lang) && /samantha|female/i.test(v.name))
    || voices.find((v) => /en-US/i.test(v.lang))
    || voices.find((v) => /^en/i.test(v.lang))
    || null;
}
