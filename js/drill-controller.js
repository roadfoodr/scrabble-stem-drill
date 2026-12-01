// Provider-agnostic drill loop. Talks only to the SttProvider / TtsProvider / ChatProvider
// interfaces (see js/providers/index.js), never to a vendor. No DOM access, so Node tests
// can drive it with fake providers.
import * as R from './replies.js';
import { classify, normalize, tokenize, isAdvanceConfirmation, isRackAnagram, isLetterRun } from './utterance.js';

const DEFAULTS = {
  tailMs: 450,          // keep the mic gated this long after playback ends (speaker / Bluetooth delay)
  echoWindowMs: 2500,   // after the gate reopens, drop transcripts that repeat the end of our own speech
  idleMs: 4 * 60 * 1000,
  historyTurns: 3,
  graceMs: 900,         // wait this long after a final for more speech before replying (?grace=)
  maxHoldMs: 3000,      // once more speech has started, wait at most this long for its final
  spellCarryMs: 5000,   // keep a few spelled letters this long, waiting for the rest of the word
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export class DrillController {
  constructor({ state, stt, tts, chat = null, fallbackStt = null, fallbackTts = null, options = {} }) {
    this.state = state;
    this.stt = stt;
    this.tts = tts;
    this.chat = chat;
    this._fallbackStt = fallbackStt;   // () => SttProvider
    this._fallbackTts = fallbackTts;   // () => TtsProvider
    this.opt = { ...DEFAULTS, ...options };

    this.onUi = null;         // ({ statusText?, heardText?, clearHeard? }) => void
    this.onPause = null;      // (message) => void   quiet too long, or the user said "pause": caller should pause
    this.onProviders = null;  // ({ stt, tts, chat, degraded }) => void

    this._active = false;
    this._chain = Promise.resolve();
    this._speaking = 0;
    this._lastSpoken = null;       // { tokens, gateOpenedAt }
    this._history = [];
    this._idleTimer = null;
    this._degraded = false;
    this.log = [];
    this.onLog = null;        // (entries) => void
    this._pending = [];
    this._flushTimer = null;
  }

  // ---------- lifecycle ----------

  async start() {
    this._active = true;
    if (!this.state.current) {
      this.state.buildQueue();
      this.state.loadPrompt(0);
    }
    this._wireStt(this.stt);
    this._emitProviders();
    this._ui({ statusText: '' });
    try {
      await this.stt.start({ keyterms: this._keyterms() });
    } catch (err) {
      await this._sttFailed(err);
    }
    this.stt.pause();   // gate closed while we announce
    this._resetIdle();
    this._prefetch();
    await this._enqueue(async () => {
      if (this.state.awaitingAdvance) await this._speak(R.recap(this.state.getRecap()));
      else await this._speak(R.prompt(this.state.current.stem, this.state.current.letter));
    });
  }

  stop() {
    this._active = false;
    clearTimeout(this._idleTimer);
    clearTimeout(this._flushTimer);
    this._pending = [];
    try { this.tts.cancel(); } catch {}
    try { this.stt.stop(); } catch {}
  }

  // Buttons
  hint() { this._resetIdle(); return this._enqueue(() => this._doHint()); }
  skip() { this._resetIdle(); return this._enqueue(() => this._doSkip()); }

  // ---------- STT wiring ----------

  _wireStt(stt) {
    stt.onTranscript = ({ text, isFinal }) => {
      if (!this._active) return;
      if (!isFinal) {
        if (text && !this._speaking) this._ui({ heardText: text, interim: true });
        if (text) this._userStillTalking();
        return;
      }
      const echo = this._isEcho(text);
      this._log(echo ? 'echo-dropped' : 'heard', text);
      if (echo) return;
      this._resetIdle();
      this._collect(text);
    };
    stt.onSpeechStart = () => { if (this._active) this._userStillTalking(); };
    stt.onError = (err) => { if (this._active) this._enqueue(() => this._sttFailed(err)); };
  }

  // ---------- reply debounce ----------
  // There is no barge-in: once a reply starts, the mic is gated. So after a final transcript we
  // wait a short grace period, and if the player starts speaking again (SpeechStarted / interim
  // text) we keep waiting, then answer everything said in one reply. Without this, a pause
  // between "aunties ... sinuate" let the reply start and gate off the second word.

  _collect(text) {
    // An unfinished spelling from a moment ago ("s t a i" ... long pause ... "d e r") is
    // stitched onto what comes next.
    const carry = this._spellCarry;
    this._spellCarry = null;
    if (carry && Date.now() - carry.at <= this.opt.spellCarryMs && isLetterRun(text)) {
      text = `${carry.text} ${text}`;
    }
    this._pending.push(text);
    this._armFlush(this.opt.graceMs);
  }

  _userStillTalking() {
    if (!this._pending.length) return;
    // Hold the reply until the next final, but never longer than maxHoldMs.
    this._armFlush(this.opt.maxHoldMs);
  }

  _armFlush(ms) {
    clearTimeout(this._flushTimer);
    if (ms <= 0) { this._flush(); return; }
    this._flushTimer = setTimeout(() => this._flush(), ms);
  }

  _flush() {
    clearTimeout(this._flushTimer);
    const parts = this._pending;
    this._pending = [];
    if (!parts.length || !this.state.current) return;
    const ctx = { targets: this.state.current.targets, found: this.state.current.found };
    // Only a few spelled letters so far (too short to be a word): wait for the rest.
    const all = parts.join(' ');
    if (isLetterRun(all) && classify(all, ctx).type === 'noise') {
      this._spellCarry = { text: all, at: Date.now() };
      return;
    }
    const kinds = parts.map((p) => classify(p, ctx).type);
    // Several guess fragments become one utterance (one combined reply); anything with a
    // command or a question is handled part by part, in order.
    if (parts.length > 1 && kinds.every((k) => k === 'guesses' || k === 'miss' || k === 'noise')) {
      const text = parts.join(' ');
      this._enqueue(() => this._handle(text));
    } else {
      for (const p of parts) this._enqueue(() => this._handle(p));
    }
  }

  async _sttFailed(err) {
    console.warn('[drill] STT failed', err);
    if (!this._fallbackStt || this.stt.isFallback) {
      this._ui({ statusText: 'Speech recognition is unavailable. Use the buttons, or Pause and Resume.' });
      return;
    }
    try { this.stt.stop(); } catch {}
    this.stt = this._fallbackStt();
    this._degraded = true;
    this._wireStt(this.stt);
    this._emitProviders();
    try {
      await this.stt.start({ keyterms: this._keyterms() });
      if (this._speaking) this.stt.pause();
    } catch (e) {
      this._ui({ statusText: 'Speech recognition is unavailable. Use the buttons, or Pause and Resume.' });
    }
  }

  // The challenge's targets plus the command words (the bench heard a synthetic "ready"
  // as "ratty"/"radi" without help). Lower case, per Deepgram's keyterm guidance for
  // ordinary words: upper-case keyterms turned the user's "terrain" into "train".
  _keyterms() {
    const words = this.state.current ? Array.from(this.state.current.targets, (w) => w.toLowerCase()) : [];
    return [...words, 'ready', 'hint', 'clue', 'skip', 'repeat', 'redo', 'pause'];
  }

  // ---------- echo control ----------

  _isEcho(text) {
    const ls = this._lastSpoken;
    // While we speak, the provider gate (silence frames / dropped results) blocks echo, so a
    // final that arrives now is the user's turn from before the gate closed: keep it.
    if (!ls || this._speaking) return false;
    if (Date.now() - ls.gateOpenedAt >= this.opt.echoWindowMs) return false;
    const toks = tokenize(normalize(text));
    if (!toks.length) return true;
    // The tail that leaks past the gate is about the last half-second: two words at most.
    // Keep it that short, or "ready" right after "Say ready when you are." would be lost.
    const tail = ls.tokens.slice(-2);
    if (toks.length <= 2 && toks.every((t) => tail.includes(t))) return true;
    // A whole-phrase echo (gate failed): most tokens match what we just said.
    if (toks.length >= 3) {
      const said = new Set(ls.tokens);
      const hits = toks.filter((t) => said.has(t)).length;
      if (hits / toks.length >= 0.8) return true;
    }
    return false;
  }

  // ---------- speech ----------

  _enqueue(fn) {
    this._chain = this._chain.then(() => (this._active ? fn() : undefined)).catch((e) => console.error('[drill]', e));
    return this._chain;
  }

  // hold: more speech follows right away (multi-sentence chat), so skip the tail and leave the
  // gate closed; the caller reopens it with _reopenGate().
  async _speak(text, { hold = false } = {}) {
    if (!text || !this._active) return;
    this._log('said', text);
    this._speaking++;
    // Close the mic gate when audio actually starts (echo can't begin earlier), so the player
    // is still heard while the reply is being fetched. Providers without onStart: close now.
    const tts = this.tts;
    if (!tts.supportsOnStart) this.stt.pause();
    try {
      await tts.speak(text, { onStart: () => this.stt.pause() });
      this.stt.pause();   // in case onStart never fired (empty audio)
    } catch (err) {
      this.stt.pause();
      await this._ttsFailed(err, text);
    }
    this._lastSpoken = { tokens: tokenize(normalize(text)), gateOpenedAt: Date.now() };
    if (hold) { this._speaking--; return; }
    await wait(this.opt.tailMs);
    this._speaking--;
    this._lastSpoken.gateOpenedAt = Date.now();
    if (this._speaking === 0 && this._active) this.stt.resume();
  }

  async _reopenGate() {
    this._speaking++;
    await wait(this.opt.tailMs);
    this._speaking--;
    if (this._lastSpoken) this._lastSpoken.gateOpenedAt = Date.now();
    if (this._speaking === 0 && this._active) this.stt.resume();
  }

  async _ttsFailed(err, text) {
    console.warn('[drill] TTS failed', err);
    if (!this._fallbackTts || this.tts.isFallback) return;
    this.tts = this._fallbackTts();
    this._degraded = true;
    this._emitProviders();
    try { await this.tts.speak(text); } catch {}
  }

  // ---------- transcript handling ----------

  async _handle(text) {
    const s = this.state;
    if (!s.current) return;
    const norm = normalize(text);

    if (s.awaitingAdvance) {
      if (isAdvanceConfirmation(norm)) return this._advance();
      const c = classify(text, { targets: s.current.targets, found: s.current.found });
      if (c.type === 'command' && c.command === 'repeat') return this._speak(R.recap(s.getRecap()));
      if (c.type === 'command' && c.command === 'skip') return this._advance();
      if (c.type === 'command' && c.command === 'redo') return this._redo();
      if (c.type === 'command' && c.command === 'pause') return this._pause(R.pausingIdle(), 'Paused. Tap Resume to continue.');
      if (c.type === 'chat') return this._chat(text);
      if (c.type === 'noise' || c.type === 'empty') return;
      this._ui({ heardText: text });
      return this._speak(R.readyPrompt());
    }

    const c = classify(text, { targets: s.current.targets, found: s.current.found });
    switch (c.type) {
      case 'command':
        if (c.command === 'hint') return this._doHint();
        if (c.command === 'skip') return this._doSkip();
        if (c.command === 'repeat') return this._speak(R.prompt(s.current.stem, s.current.letter));
        if (c.command === 'giveUp') return this._endChallenge('give_up');
        if (c.command === 'redo') return this._redo();
        if (c.command === 'pause') return this._pause(R.pausingIdle(), 'Paused. Tap Resume to continue.');
        return;
      case 'guesses':
        return this._applyGuesses(c, text);
      case 'miss':
        this._ui({ heardText: c.unmatched.join(', ') });
        return this._speak(c.anagrams.length ? R.notInSetWords(c.anagrams) : R.misheard(c.unmatched[0]));
      case 'chat':
        return this._chat(text);
      default:
        if (c.type === 'noise') this._ui({ heardText: text });
    }
  }

  async _applyGuesses(c, text) {
    const s = this.state;
    const got = [], dup = [];
    for (const m of c.matches) {
      const status = s.markFound(m.word);
      if (status === 'correct') got.push(m.word);
      else if (status === 'duplicate') dup.push(m.word);
    }
    if (got.length) this._ui({ statusText: `Got ${got.join(', ')}`, clearHeard: true });
    else this._ui({ heardText: text });

    if (s.allFound) {
      const lead = got.length ? R.correct(got, 0).replace(/ That's all of them\.$/, '') : '';
      return this._endChallenge('complete', lead);
    }
    if (got.length && dup.length) return this._speak(R.mixed(got, dup, s.remainingCount));
    // Wrong anagrams said in the same breath ("seating and staired") get called out too.
    const wrong = c.unmatched.filter((w) => isRackAnagram(w, s.current.targets));
    if (got.length) return this._speak(R.correct(got, s.remainingCount, wrong));
    return this._speak(R.duplicate(dup));
  }

  async _doHint() {
    const s = this.state;
    if (!s.current) return;
    if (s.awaitingAdvance) return this._speak(R.readyPrompt());
    const h = s.advanceHint();
    if (!h) return;
    if (!h.autoComplete) {
      this._ui({ statusText: `Hint: ${h.displayText || h.text}`, clearHeard: true });
      return this._speak(h.word ? R.hint(h) : R.allFoundAlready());
    }
    s.markFound(h.word, 'hint');
    this._ui({ statusText: `Revealed: ${h.word}`, clearHeard: true });
    if (s.allFound) {
      return this._endChallenge('complete', R.reveal(h.word, 0).replace(/ That's all of them\.$/, ''));
    }
    return this._speak(R.reveal(h.word, s.remainingCount));
  }

  async _doSkip() {
    const s = this.state;
    if (!s.current) return;
    s.clearChallengeEnd();
    s.skip();
    this._onNewChallenge();
    return this._speak(`${R.skipping()} ${R.prompt(s.current.stem, s.current.letter)}`);
  }

  // "Redo" / "do over": the same challenge from scratch, announced again.
  async _redo() {
    const s = this.state;
    s.restartCurrent();
    this._onNewChallenge();
    return this._speak(`${R.startingOver()} ${R.prompt(s.current.stem, s.current.letter)}`);
  }

  // Say why, keeping the mic closed, then have the caller pause (as the Pause button does).
  // Anything queued behind this never runs: pausing stops the controller.
  async _pause(text, message) {
    clearTimeout(this._idleTimer);
    await this._speak(text, { hold: true });
    if (this._active) this.onPause?.(message);
  }

  // lead: what to say first in the same breath (the last word found or revealed).
  async _endChallenge(reason, lead = '') {
    const recap = this.state.beginChallengeEnd(reason);
    this._ui({ statusText: 'Say "ready" for the next challenge.', clearHeard: true });
    return this._speak(lead ? `${lead} ${R.recap(recap)}` : R.recap(recap));
  }

  async _advance() {
    const s = this.state;
    s.advanceIfConfirmed();
    this._onNewChallenge();
    return this._speak(R.prompt(s.current.stem, s.current.letter));
  }

  _onNewChallenge() {
    this._history = [];
    this._spellCarry = null;
    this._ui({ statusText: '', clearHeard: true });
    try { this.stt.setKeyterms(this._keyterms()); } catch {}
    this._prefetch();
  }

  // Warm the TTS cache (if the provider has one) with likely next phrases.
  _prefetch() {
    if (!this.tts.prefetch) return;
    const s = this.state;
    const next = s.queue[(s.idx + 1) % s.queue.length];
    const phrases = [R.notInSet(), R.readyPrompt(), R.didntCatch()];
    if (next) phrases.push(R.prompt(next.stem, next.letter));
    phrases.forEach((p, i) => setTimeout(() => this._active && this.tts.prefetch(p), 1500 + i * 400));
  }

  // ---------- LLM side channel ----------

  _chatContext() {
    const s = this.state;
    const c = s.current;
    const inRecap = s.awaitingAdvance;
    return {
      stem: c.stem,
      letter: c.letter,
      total: c.targets.size,
      foundWords: s.foundWords,
      hintedWords: Array.from(c.hinted),
      remainingCount: s.remainingCount,
      inRecap,
      // Remaining words are only sent once they have been read out in the recap.
      allWords: inRecap ? s.allWords : null,
    };
  }

  async _chat(text) {
    this._ui({ heardText: text });
    if (!this.chat) return this._speak(R.didntCatch());
    let spokeAny = false;
    let pending = Promise.resolve();
    let reply = '';
    try {
      reply = await this.chat.reply({
        context: this._chatContext(),
        history: this._history.slice(-this.opt.historyTurns * 2),
        utterance: text,
        onSentence: (sentence) => {
          spokeAny = true;
          // Sentences play back to back; the gate reopens once, after the last one.
          pending = pending.then(() => this._speak(sentence, { hold: true }));
        },
      });
      await pending;
      if (spokeAny) await this._reopenGate();
      else if (reply) await this._speak(reply);
    } catch (err) {
      console.warn('[drill] chat failed', err);
      await pending;
      if (spokeAny) await this._reopenGate();
      else await this._speak(R.didntCatch());
      return;
    }
    if (reply) {
      this._history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    }
  }

  // ---------- idle ----------

  _resetIdle() {
    clearTimeout(this._idleTimer);
    if (!this._active) return;
    this._idleTimer = setTimeout(() => this._onIdleTimeout(), this.opt.idleMs);
    this._idleTimer?.unref?.();   // Node tests only
  }

  _onIdleTimeout() {
    if (!this._active) return;
    this._enqueue(() => this._pause(R.pausingIdle(), 'Paused after a few quiet minutes. Tap Resume to continue.'));
  }

  // ---------- UI ----------

  _ui(update) { this.onUi?.(update); }

  // Last 40 events, for ?debug=1 and field bug reports.
  _log(kind, text) {
    this.log.push({ at: new Date().toLocaleTimeString(), kind, text });
    if (this.log.length > 40) this.log.shift();
    this.onLog?.(this.log);
  }

  _emitProviders() {
    this.onProviders?.({
      stt: this.stt.label,
      tts: this.tts.label,
      chat: this.chat?.label || 'none',
      degraded: this._degraded,
    });
  }
}
