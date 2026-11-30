import { GeminiSession } from './gemini-session.js';
import { AudioCapture } from './audio-capture.js';
import { AudioPlayback } from './audio-playback.js';
import { buildChallengePrompt } from './system-prompt.js';
import { checkGuess, isRackAnagram, leftPhrase, normWord, recapText, say, spoken } from './guess-check.js';

// Half-duplex: while Gemini's reply is queued or playing, plus this tail, the mic sends
// silence instead of audio. On a car speaker Gemini otherwise hears itself, cuts itself
// off, and scores target words from its own confirmations, hints and recap.
const DEFAULT_TAIL_MS = 450;
// A reply longer than this is a runaway turn (the longest recap is ~14 s): stop playing it.
const MAX_TURN_AUDIO_S = 25;
// Guesses that arrive this soon after the mic reopens are checked against Gemini's own
// transcript of the user's audio. When the speaker delay is longer than the tail, a scrap
// of the reply leaks in ("es" from "bingos"), and Gemini will score it as a target and even
// fill `heard` with that target. The transcript is the independent signal.
const ECHO_WINDOW_MS = 3000;
const MIN_GUESS_LETTERS = 4;

const words = (s) => String(s || '').toUpperCase().replace(/[^A-Z ]+/g, ' ').trim().split(/\s+/).filter(Boolean);

export class GeminiDrill {
  // options: { tailMs, silenceMs, endSensitivity } (the last two go to GeminiSession).
  constructor(drillState, workerUrl, options = {}) {
    this.state = drillState;
    this._workerUrl = workerUrl;
    this._options = options;
    this._tailMs = options.tailMs ?? DEFAULT_TAIL_MS;
    this._session = null;
    this._capture = null;
    this._playback = null;
    this._advancing = false;
    this._lastPlayingAt = -Infinity;
    this._silence = null;
    this._turnAudioS = 0;        // seconds of reply audio in the current model turn
    this._dropTurnAudio = false; // runaway guard tripped: ignore audio until turnComplete
    this._replyText = '';        // transcript of the current / last spoken reply
    this._replyOpen = false;
    this._userChunks = [];       // [{ t, text }] Gemini's input transcription, timestamped
    this._consumedAt = -Infinity; // user transcript before this has been judged already
    this.log = [];               // recent guard decisions, for debugging

    this.onUiUpdate = null;            // ({ statusText?: string, heardText?: string, clearHeard?: boolean }) => void
    this.onFallbackToOffline = null;   // () => void
  }

  async start() {
    this._playback = new AudioPlayback();
    await this._openSession();
  }

  stop() {
    this._closeSession();
    this._playback?.close();
    this._playback = null;
  }

  // True while the mic must stay muted: reply audio queued or playing, or within the tail.
  get gated() {
    const now = performance.now();
    if (this._playback?.isPlaying) this._lastPlayingAt = now;
    return now - this._lastPlayingAt < this._tailMs;
  }

  _onMicChunk(pcm) {
    if (!this._session) return;
    if (this.gated) {
      // Same length of digital silence, so Gemini's speech detection sees a pause, not a gap.
      if (!this._silence || this._silence.byteLength !== pcm.byteLength) this._silence = new ArrayBuffer(pcm.byteLength);
      this._session.sendAudio(this._silence);
    } else {
      this._session.sendAudio(pcm);
    }
  }

  async _openSession() {
    const targets = Array.from(this.state.current.targets);
    const found = Array.from(this.state.current.found);

    this._session = new GeminiSession(this._workerUrl, {
      silenceMs: this._options.silenceMs,
      endSensitivity: this._options.endSensitivity,
      noInterruption: this._options.noInterruption,
    });
    this._capture = new AudioCapture();
    this._turnAudioS = 0;
    this._dropTurnAudio = false;

    this._session.onAudio = (base64) => {
      if (base64 === '') { this._playback?.flush(); return; }
      if (this._dropTurnAudio) return;
      // base64 of 24 kHz 16-bit mono: 4 chars = 3 bytes, 48000 bytes per second.
      this._turnAudioS += (base64.length * 3) / 4 / 48000;
      if (this._turnAudioS > MAX_TURN_AUDIO_S) {
        console.warn('GeminiDrill: runaway reply, dropping the rest of this turn');
        this._dropTurnAudio = true;
        this._playback?.flush();
        return;
      }
      this._playback?.enqueue(base64);
    };

    this._session.onTranscript = ({ who, text }) => {
      if (who === 'user') {
        this._userChunks.push({ t: performance.now(), text });
        if (this._userChunks.length > 30) this._userChunks.shift();
        return;
      }
      if (!this._replyOpen) { this._replyText = ''; this._replyOpen = true; }
      this._replyText += text;
    };

    this._session.onTurnComplete = () => {
      this._turnAudioS = 0;
      this._dropTurnAudio = false;
      this._replyOpen = false;
    };

    this._session.onToolCall = (name, args) => {
      if (name === 'request_hint') {
        return this._requestHint();
      } else if (name === 'mark_word_found') {
        return this._handleWordFound(args.word, args.heard);
      } else if (name === 'report_incorrect_guess') {
        return this._handleIncorrectGuess(args.heard);
      } else if (name === 'end_challenge') {
        return this._handleEndChallenge(args.reason);
      } else if (name === 'advance_to_next_challenge') {
        return this._handleAdvanceToNextChallenge();
      }

      return { status: 'ignored' };
    };

    this._session.onError = (err) => {
      this._emitUiUpdate({ statusText: `Connection error: ${err.message}`, clearHeard: true });
    };

    this._session.onDisconnect = (info) => {
      console.log('GeminiDrill: onDisconnect fired', info || null);
      this.onFallbackToOffline?.();
    };

    const prompt = buildChallengePrompt(
      this.state.current.stem,
      this.state.current.letter,
      targets,
      found,
      this.state.current.pendingAdvanceReason
    );

    console.log('GeminiDrill: connecting...');
    await this._session.connect(prompt);
    console.log('GeminiDrill: connected, starting capture...');
    await this._capture.start();
    this._capture.onChunk = (pcm) => this._onMicChunk(pcm);
    if (this.state.awaitingAdvance) {
      this._session.sendText('We are waiting after the recap. Briefly remind the user to say ready when they want the next challenge.');
    } else {
      this._session.sendText('Start the drill. Announce the stem and letter.');
    }
    console.log('GeminiDrill: session fully open');
    this._emitUiUpdate({ statusText: 'Listening…' });
  }

  _closeSession() {
    this._capture?.stop();
    this._capture = null;
    if (this._session) this._session.onDisconnect = null;
    this._session?.disconnect();
    this._session = null;
  }

  _emitUiUpdate(update) {
    this.onUiUpdate?.(update);
  }

  _recapStatusText() {
    const recap = this.state.getRecap();
    if (!recap) return 'Say ready when you want the next challenge.';
    return `Recap: ${recap.allWords.join(', ')}\nSay ready when you want the next challenge.`;
  }

  // Enter recap mode and return what Gemini should read.
  _beginRecap(reason) {
    const recap = this.state.beginChallengeEnd(reason);
    this._emitUiUpdate({ statusText: this._recapStatusText(), clearHeard: true });
    return recapText(recap);
  }

  _handleWordFound(word, heard) {
    if (this.state.awaitingAdvance) {
      // Usually the recap leaking back through the speaker: answer with silence.
      return { status: 'ignored', spokenText: '' };
    }

    const targets = this.state.current.targets;

    // Gemini sometimes treats a hint reveal it was told to read as a guess of that word.
    const r = this._lastReveal;
    if (r && r.word === normWord(word) && performance.now() - r.at < 10000) {
      this._lastReveal = null;
      return { status: 'ok', kind: 'hintReveal', word: r.word, spokenText: r.spokenText };
    }

    if (this._guessLooksLikeEcho('mark_word_found')) {
      return { status: 'ignored', spokenText: '' };
    }

    // `heard` is Gemini's own claim and can simply repeat the target, so the transcript
    // gets a say too: a rack anagram that isn't a target, in either, is a wrong answer.
    const transcriptAnagram = words(this._userTextSinceReopen()).find((t) => !targets.has(t) && isRackAnagram(t, targets));
    const checked = checkGuess(word, transcriptAnagram || heard, targets);
    if (checked.rejected) {
      this._emitUiUpdate({ heardText: checked.word });
      return { status: 'invalid', heard: checked.word, spokenText: spoken.notInSet(checked.word) };
    }

    const result = this.state.markFound(checked.word);
    if (result === 'invalid') {
      const shown = normWord(heard) || checked.word;
      this._emitUiUpdate({ heardText: shown });
      return { status: 'invalid', heard: shown, spokenText: spoken.notInSet() };
    }

    this._emitUiUpdate({ statusText: `${checked.word}: ${result}`, clearHeard: true });

    if (result === 'duplicate') {
      return { status: 'duplicate', word: checked.word, spokenText: spoken.duplicate(checked.word) };
    }

    if (this.state.allFound) {
      return {
        status: 'correct',
        word: checked.word,
        remainingCount: 0,
        challengeComplete: true,
        spokenText: `${say(checked.word)}. ${this._beginRecap('complete')}`,
      };
    }

    return {
      status: 'correct',
      word: checked.word,
      remainingCount: this.state.remainingCount,
      foundCount: this.state.foundCount,
      spokenText: spoken.correct(checked.word, this.state.remainingCount),
    };
  }

  // A scrap too short to be a guess, or the tail of Gemini's own reply leaking back in
  // just after playback (speaker delay longer than the gate's tail).
  _isEchoFragment(text) {
    if (normWord(text).length < 3) return true;
    if (performance.now() - this._lastPlayingAt > ECHO_WINDOW_MS) return false;
    const tail = new Set(words(this._replyText).slice(-3));
    const heard = words(text);
    return heard.length > 0 && heard.every((x) => tail.has(x));
  }

  // What the user said since the mic last reopened, per Gemini's input transcription.
  _userTextSinceReopen() {
    const from = Math.max(this._lastPlayingAt + this._tailMs, this._consumedAt);
    return this._userChunks.filter((c) => c.t >= from).map((c) => c.text).join(' ').trim();
  }

  // Decide whether a tool call that claims a guess is really echo. Every call in one socket
  // message sees the same transcript; it is marked judged once that message is handled.
  _guessLooksLikeEcho(tool) {
    const now = performance.now();
    const msSinceReopen = Math.round(now - (this._lastPlayingAt + this._tailMs));
    const text = this._userTextSinceReopen();
    let echo = false;
    if (msSinceReopen <= ECHO_WINDOW_MS) {
      echo = !text || normWord(text).length < MIN_GUESS_LETTERS || this._isEchoFragment(text);
    }
    const entry = { tool, msSinceReopen, transcript: text, echo };
    this.log.push(entry);
    if (this.log.length > 40) this.log.shift();
    console.log('GeminiDrill: guess check', entry);
    setTimeout(() => { this._consumedAt = Math.max(this._consumedAt, now); }, 0);
    return echo;
  }

  _handleIncorrectGuess(heard) {
    const text = String(heard || '').trim();
    if (!text) return { status: 'ignored', spokenText: '' };
    if (this._isEchoFragment(text) || this._guessLooksLikeEcho('report_incorrect_guess')) {
      console.log('GeminiDrill: ignoring echo fragment', text);
      return { status: 'ignored', spokenText: '' };
    }
    if (this.state.awaitingAdvance) return { status: 'ignored', spokenText: '' };
    const w = normWord(text);
    // Gemini sometimes reports a real target here; score it like any guess.
    if (this.state.current.targets.has(w)) return this._handleWordFound(w, w);
    this._emitUiUpdate({ heardText: text });
    // A real anagram of the rack is a wrong answer; anything else is most likely a mishearing.
    const spokenText = isRackAnagram(w, this.state.current.targets) ? spoken.notInSet(w) : spoken.misheard(text);
    return { status: 'ok', heard: text, spokenText };
  }

  _handleEndChallenge(reason) {
    const normalized = String(reason || 'other').trim().toLowerCase() || 'other';
    if (normalized === 'skip') {
      return this._handleAdvanceToNextChallenge(true);
    }
    if (this.state.awaitingAdvance) {
      return { status: 'ok', awaitingAdvance: true, spokenText: spoken.waitingForReady() };
    }
    const spokenText = this._beginRecap(normalized);
    return { status: 'ok', reason: normalized, awaitingAdvance: true, spokenText };
  }

  async _nextChallenge() {
    this._closeSession();
    this.state.next();
    this._emitUiUpdate({
      statusText: 'Initializing…',
      clearHeard: true,
    });
    await this._openSession();
    this._advancing = false;
  }

  _handleAdvanceToNextChallenge(force = false) {
    if ((!this.state.awaitingAdvance && !force) || this._advancing) {
      return { status: 'ignored' };
    }
    this._advancing = true;
    // Let the acknowledgement finish playing before the session swap.
    setTimeout(() => {
      this._nextChallenge().catch((err) => {
        this._advancing = false;
        this._emitUiUpdate({
          statusText: `Connection error: ${err.message}`,
          clearHeard: true,
        });
      });
    }, 0);
    return { status: 'ok', advancing: true };
  }

  _requestHint() {
    if (this.state.awaitingAdvance) {
      return {
        status: 'waiting',
        spokenText: spoken.waitingForReady(),
        awaitingAdvance: true,
      };
    }

    const hint = this.state.advanceHint();
    if (!hint) return { status: 'ignored' };

    if (hint.autoComplete) {
      const status = this.state.markFound(hint.word, 'hint');

      if (status === 'correct' && this.state.allFound) {
        return {
          status: 'ok',
          kind: 'autoComplete',
          word: hint.word,
          spokenText: `${spoken.reveal(hint.word)} ${this._beginRecap('complete')}`,
          challengeComplete: true,
        };
      }

      this._emitUiUpdate({
        statusText: `${hint.word}: ${status} (hint)`,
        clearHeard: true,
      });
      const spokenText = `${spoken.reveal(hint.word)} ${status === 'correct' ? leftPhrase(this.state.remainingCount) : ''}`.trim();
      this._lastReveal = { word: hint.word, spokenText, at: performance.now() };
      return {
        status: 'ok',
        kind: 'autoComplete',
        word: hint.word,
        spokenText,
        remainingCount: this.state.remainingCount,
      };
    }

    this._emitUiUpdate({
      statusText: `Hint: ${hint.displayText || hint.text}`,
      clearHeard: true,
    });
    // Level 1 letters are spaced so "RE" isn't read as a word.
    const spokenText = hint.level === 1 && hint.word ? spoken.hintStart(hint.word) : `${hint.text}.`;
    return {
      status: 'ok',
      kind: 'hint',
      text: hint.text,
      spokenText,
    };
  }

  doHint() {
    if (this.state.awaitingAdvance) {
      this._session?.sendText('We are still waiting after the recap. Briefly remind the user to say ready when they want the next challenge.');
      return;
    }

    const hintResult = this._requestHint();
    if (!hintResult || hintResult.status !== 'ok') return;
    this._session?.sendText(`The user pressed the hint button. This is not a guess: do not call any tool. Say exactly this and nothing else: "${hintResult.spokenText}"`);
  }

  async doSkip() {
    if (this.state.awaitingAdvance) return;
    this._handleAdvanceToNextChallenge(true);
  }
}
