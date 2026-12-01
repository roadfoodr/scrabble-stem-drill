import { GeminiSession } from './gemini-session.js';
import { AudioCapture } from './audio-capture.js';
import { AudioPlayback } from './audio-playback.js';
import { buildChallengePrompt } from './system-prompt.js';
import { batchText, checkGuess, isRackAnagram, leftPhrase, normWord, recapText, say, soundsLikeEnding, soundsLikeHint, soundsLikePause, soundsLikeRedo, spoken, unbackedCredits } from './guess-check.js';

// Half-duplex: while Gemini's reply is queued or playing, plus this tail, the mic sends
// silence instead of audio. On a car speaker Gemini otherwise hears itself, cuts itself
// off, and scores target words from its own confirmations, hints and recap.
const DEFAULT_TAIL_MS = 450;
// A reply longer than this is a runaway turn (the longest recap is ~14 s): stop playing it.
const MAX_TURN_AUDIO_S = 25;
// Guesses that arrive this soon after the mic reopens are checked for echo: when the
// speaker delay is longer than the tail, the end of the reply can leak in, and Gemini may
// score it as a target. A transcript repeating the reply's last words marks it as echo.
const ECHO_WINDOW_MS = 3000;
const TRANSCRIPT_WAIT_MS = 800;
// No speech, tool call or button press for this long: say so and pause (saves Gemini cost).
const DEFAULT_IDLE_MS = 4 * 60 * 1000;
// Reconnect attempts after a dropped socket or a server goAway. Resuming with the handle
// keeps Gemini's context, but Gemini refuses it ("already connected to an existing client")
// until the old upstream connection has closed, which can lag a drop; so resume twice, then
// open a fresh session from the drill state (the prompt carries targets and found words).
const RECONNECT_PLAN = [
  { delayMs: 0, resume: true },
  { delayMs: 1500, resume: true },
  { delayMs: 500, resume: false },
  { delayMs: 2000, resume: false },
];
// Worst case before offline mode: 4 delays (4 s) + 4 timeouts (20 s) if the network hangs.
const CONNECT_TIMEOUT_MS = 5000;

const words = (s) => String(s || '').toUpperCase().replace(/[^A-Z ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A guess the app declined. Said explicitly: an empty, statusless reply left Gemini holding
// the word, and it re-sent it on the user's next sound.
const notCredited = (spokenText) => ({
  status: 'not_credited',
  note: 'This word was not counted: the user did not say it. Do not report it again unless the user says it again.',
  spokenText,
});
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms))]);

export class GeminiDrill {
  // options: { tailMs, idleMs, silenceMs, endSensitivity, noInterruption }
  // (the last three go to GeminiSession).
  constructor(drillState, workerUrl, options = {}) {
    this.state = drillState;
    this._workerUrl = workerUrl;
    this._options = options;
    this._tailMs = options.tailMs ?? DEFAULT_TAIL_MS;
    this._idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this._session = null;
    this._capture = null;
    this._playback = null;
    this._advancing = false;
    this._stopped = false;
    this._reconnecting = false;
    this._pendingGoAway = false;
    this._kickoffPending = false; // the challenge hasn't been announced on any session yet
    this._idleTimer = null;
    this._lastPlayingAt = -Infinity;
    this._silence = null;
    this._turnAudioS = 0;        // seconds of reply audio in the current model turn
    this._dropTurnAudio = false; // runaway guard tripped: ignore audio until turnComplete
    this._replyText = '';        // transcript of the current / last spoken reply
    this._replyOpen = false;
    this._userChunks = [];       // [{ t, text }] Gemini's input transcription, timestamped
    this._consumedAt = -Infinity; // user transcript before this has been judged already
    this._t0 = performance.now();
    this.log = [];               // [{ at, kind, text }] for the ?debug=1 panel

    this.onUiUpdate = null;            // ({ statusText?: string, heardText?: string, clearHeard?: boolean }) => void
    this.onFallbackToOffline = null;   // () => void
    this.onPause = null;               // (message) => void; quiet too long, or the user said "pause": the caller should pause
    this.onLog = null;                 // (entries) => void
  }

  async start() {
    this._stopped = false;
    this._playback = new AudioPlayback();
    await this._openSession();
    this._resetIdle();
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._idleTimer);
    this._closeSession();
    this._capture?.stop();
    this._capture = null;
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
    if (this.gated || this._pausing) {
      // Same length of digital silence, so Gemini's speech detection sees a pause, not a gap.
      if (!this._silence || this._silence.byteLength !== pcm.byteLength) this._silence = new ArrayBuffer(pcm.byteLength);
      this._session.sendAudio(this._silence);
    } else {
      this._session.sendAudio(pcm);
    }
  }

  // --- Debug log (?debug=1) ---

  _log(kind, text) {
    const now = performance.now();
    const last = this.log[this.log.length - 1];
    // Transcripts arrive in pieces: join consecutive pieces of the same kind.
    if (last && last.kind === kind && (kind === 'heard' || kind === 'said') && now - last.t < 1500) {
      // Reply pieces carry their own spaces ("Seven " + "left."); transcript pieces may not.
      last.text = `${last.text}${kind === 'said' ? '' : ' '}${text}`.replace(/\s+/g, ' ');
      last.t = now;
    } else {
      const s = Math.floor((now - this._t0) / 1000);
      const at = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      this.log.push({ t: now, at, kind, text: String(text) });
      if (this.log.length > 60) this.log.shift();
    }
    this.onLog?.(this.log);
  }

  // --- Idle pause ---

  _resetIdle() {
    clearTimeout(this._idleTimer);
    if (this._stopped || !this._idleMs) return;
    this._idleTimer = setTimeout(() => this._onIdleTimeout(), this._idleMs);
  }

  async _onIdleTimeout() {
    if (this._stopped) return;
    this._log('idle', `quiet for ${Math.round(this._idleMs / 1000)} s, pausing`);
    this._session?.sendText(`The user has been quiet for a while. This is not a guess: do not call any tool. Say exactly this and nothing else: "${spoken.pausing()}"`);
    await this._pauseAfterReply('Paused after a few quiet minutes. Tap Resume to continue.');
  }

  // Let the "Pausing" line play (mic muted meanwhile), then have the caller pause.
  async _pauseAfterReply(message) {
    if (this._pausing) return;
    this._pausing = true;
    clearTimeout(this._idleTimer);
    const t0 = performance.now();
    while (!this._playback?.isPlaying && performance.now() - t0 < 4000 && !this._stopped) await sleep(100);
    while (this._playback?.isPlaying && performance.now() - t0 < 10000 && !this._stopped) await sleep(100);
    if (!this._stopped) this.onPause?.(message);
  }

  // --- Sessions ---

  _prompt() {
    return buildChallengePrompt(
      this.state.current.stem,
      this.state.current.letter,
      Array.from(this.state.current.targets),
      Array.from(this.state.current.found),
      this.state.current.pendingAdvanceReason
    );
  }

  _createSession(resumeHandle = null) {
    const session = new GeminiSession(this._workerUrl, {
      silenceMs: this._options.silenceMs,
      endSensitivity: this._options.endSensitivity,
      noInterruption: this._options.noInterruption,
      resumeHandle,
    });
    const live = () => session === this._session;

    session.onAudio = (base64) => {
      if (!live()) return;
      if (base64 === '') { this._playback?.flush(); return; }
      if (this._dropTurnAudio) return;
      // base64 of 24 kHz 16-bit mono: 4 chars = 3 bytes, 48000 bytes per second.
      this._turnAudioS += (base64.length * 3) / 4 / 48000;
      if (this._turnAudioS > MAX_TURN_AUDIO_S) {
        console.warn('GeminiDrill: runaway reply, dropping the rest of this turn');
        this._log('guard', `runaway reply cut at ${MAX_TURN_AUDIO_S} s`);
        this._dropTurnAudio = true;
        this._playback?.flush();
        return;
      }
      this._playback?.enqueue(base64);
    };

    session.onTranscript = ({ who, text }) => {
      if (!live()) return;
      if (who === 'user') {
        this._userChunks.push({ t: performance.now(), text });
        if (this._userChunks.length > 30) this._userChunks.shift();
        this._log('heard', text);
        this._resetIdle();
        return;
      }
      if (!this._replyOpen) { this._replyText = ''; this._replyOpen = true; }
      this._replyText += text;
      this._log('said', text);
    };

    session.onTurnComplete = () => {
      if (!live()) return;
      this._turnAudioS = 0;
      this._dropTurnAudio = false;
      this._replyOpen = false;
      if (this._pendingGoAway) {
        this._pendingGoAway = false;
        this._reconnect('goAway');
      }
    };

    // Gemini doesn't guarantee the user transcript arrives before its tool call. A guess the
    // echo guard will judge (soon after the mic reopened) waits briefly for it, or a real
    // word said right after a reply would look like an empty, echo-only turn.
    session.onBeforeToolCalls = async (calls) => {
      const isGuess = calls.some((c) => c.name === 'mark_word_found' || c.name === 'report_incorrect_guess');
      const credits = calls.filter((c) => c.name === 'mark_word_found');
      // Ending, restarting or pausing is checked against the transcript whenever it happens.
      const isEnd = calls.some((c) => ['end_challenge', 'restart_challenge', 'pause_drill'].includes(c.name));
      // Every guess is now checked against the transcript, so any guess waits for it.
      if (!this._userTextSinceReopen() && (isEnd || isGuess)) {
        const t0 = performance.now();
        while (!this._userTextSinceReopen() && performance.now() - t0 < TRANSCRIPT_WAIT_MS) await sleep(50);
        if (performance.now() - t0 >= 100) this._log('guard', `waited ${Math.round(performance.now() - t0)} ms for the transcript`);
      }
      this._unbacked = this._findUnbacked(credits);
      this._batchCredits = credits.length;
      this._batchHintGiven = false;
    };

    session.onAfterToolCalls = (calls, results) => {
      this._unbacked = null;
      this._combineGuessReplies(results);
    };

    session.onToolCall = (name, args) => {
      this._resetIdle();
      const result = this._dispatchTool(name, args) || { status: 'ok' };
      const shownArgs = Object.keys(args || {}).length ? ` ${JSON.stringify(args)}` : '';
      this._log('tool', `${name}${shownArgs} -> ${result.status}`);
      return result;
    };

    session.onError = (err) => {
      if (!live()) return;
      this._log('conn', `error: ${err.message}`);
    };

    session.onDisconnect = (info) => {
      if (!live()) return;
      console.log('GeminiDrill: socket closed', info || null);
      this._log('conn', `closed (${info?.code ?? '?'})`);
      this._reconnect('closed');
    };

    session.onGoAway = (timeLeft) => {
      if (!live()) return;
      this._log('conn', `server goAway (${timeLeft ?? '?'} left)`);
      // Don't cut a reply short: switch connections once the current turn completes.
      if (this._replyOpen) this._pendingGoAway = true;
      else this._reconnect('goAway');
    };

    return session;
  }

  _dispatchTool(name, args) {
    if (this._pausing) return { status: 'ignored', spokenText: '' };
    if (name === 'request_hint') return this._requestHint();
    if (name === 'mark_word_found') return this._handleWordFound(args.word, args.heard);
    if (name === 'report_incorrect_guess') return this._handleIncorrectGuess(args.heard);
    if (name === 'end_challenge') return this._handleEndChallenge(args.reason);
    if (name === 'advance_to_next_challenge') return this._handleAdvanceToNextChallenge();
    if (name === 'restart_challenge') return this._handleRestartChallenge();
    if (name === 'pause_drill') return this._handlePause();
    return { status: 'ignored' };
  }

  // A new challenge (or the first one): fresh session, kick-off text.
  async _openSession() {
    this._turnAudioS = 0;
    this._dropTurnAudio = false;
    this._pendingGoAway = false;
    this._kickoffPending = true;
    const session = this._createSession(null);
    this._session = session;
    console.log('GeminiDrill: connecting...');
    await withTimeout(session.connect(this._prompt()), CONNECT_TIMEOUT_MS);
    // The mic stays open across challenges and reconnects; open it once.
    if (!this._capture) {
      this._capture = new AudioCapture();
      await this._capture.start();
      this._capture.onChunk = (pcm) => this._onMicChunk(pcm);
    }
    this._sendKickoff(session);
    this._log('conn', `session open: ${this.state.promptText}`);
    this._emitUiUpdate({ statusText: 'Listening…' });
  }

  _sendKickoff(session) {
    this._kickoffPending = false;
    if (this.state.awaitingAdvance) {
      session.sendText('We are waiting after the recap. Briefly remind the user to say ready when they want the next challenge.');
    } else {
      session.sendText('Start the drill. Announce the stem and letter.');
    }
  }

  // Replace a dropped or expiring connection without restarting the challenge.
  async _reconnect(reason) {
    if (this._reconnecting || this._stopped) return;
    this._reconnecting = true;
    const old = this._session;
    const handle = old?.resumeHandle || null;
    this._session = null;            // mic chunks are dropped until the new session is up
    if (old) { old.onDisconnect = null; old.onGoAway = null; old.disconnect(); }
    this._emitUiUpdate({ statusText: 'Reconnecting…' });

    for (let i = 0; i < RECONNECT_PLAN.length && !this._stopped; i++) {
      const step = RECONNECT_PLAN[i];
      if (step.resume && !handle) continue;
      if (step.delayMs) await sleep(step.delayMs);
      if (this._stopped) break;
      const useHandle = step.resume ? handle : null;
      const session = this._createSession(useHandle);
      this._session = session;      // so its handlers count as live once connected
      try {
        await withTimeout(session.connect(this._prompt()), CONNECT_TIMEOUT_MS);
        if (this._stopped || this._session !== session) { session.onDisconnect = null; session.disconnect(); break; }
        this._turnAudioS = 0;
        this._dropTurnAudio = false;
        this._replyOpen = false;
        this._log('conn', `${useHandle ? 'resumed' : 'reconnected with a fresh session'} after ${reason}`);
        // A challenge whose first session never came up still needs announcing.
        if (this._kickoffPending) this._sendKickoff(session);
        this._emitUiUpdate({ statusText: 'Listening…' });
        this._reconnecting = false;
        return;
      } catch (err) {
        session.onDisconnect = null;
        session.onGoAway = null;
        session.disconnect();
        if (this._session === session) this._session = null;
        this._log('conn', `reconnect attempt ${i + 1} failed: ${err.message}`);
      }
    }
    this._reconnecting = false;
    if (!this._stopped) this.onFallbackToOffline?.();
  }

  _closeSession() {
    const s = this._session;
    this._session = null;
    if (s) { s.onDisconnect = null; s.onGoAway = null; s.disconnect(); }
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

    const transcript = this._userTextSinceReopen();

    // A lone "hint" often comes through as "and", "end" or "int", and Gemini may take it for
    // a guess. Give the hint instead (once per batch).
    if (soundsLikeHint(transcript)) return this._hintFromGuess();

    // `heard` is Gemini's own claim and can simply repeat the target, so the transcript
    // gets a say too: a rack anagram that isn't a target, in either, is a wrong answer.
    const transcriptAnagram = words(transcript).find((t) => !targets.has(t) && isRackAnagram(t, targets));
    const checked = checkGuess(word, transcriptAnagram || heard, targets);
    if (checked.rejected) {
      this._emitUiUpdate({ heardText: checked.word });
      return { status: 'invalid', heard: checked.word, spokenText: spoken.notInSet(checked.word), _say: { kind: 'notInSet', word: checked.word } };
    }

    // The transcript clearly contradicts this credit (see unbackedCredits). Alone, say what
    // was heard; in a batch with other words, drop it quietly.
    if (this._unbacked?.includes(checked.word)) {
      if (this._batchCredits > 1) return notCredited('');
      this._emitUiUpdate({ heardText: transcript });
      return { ...notCredited(spoken.misheard(transcript)), _say: { kind: 'misheard', word: transcript } };
    }

    const result = this.state.markFound(checked.word);
    if (result === 'invalid') {
      const shown = normWord(heard) || checked.word;
      this._emitUiUpdate({ heardText: shown });
      return { status: 'invalid', heard: shown, spokenText: spoken.notInSet(), _say: { kind: 'notInSet', word: null } };
    }

    this._emitUiUpdate({ statusText: `${checked.word}: ${result}`, clearHeard: true });

    if (result === 'duplicate') {
      return { status: 'duplicate', word: checked.word, spokenText: spoken.duplicate(checked.word), _say: { kind: 'duplicate', word: checked.word } };
    }

    if (this.state.allFound) {
      const recap = this._beginRecap('complete');
      return {
        status: 'correct',
        word: checked.word,
        remainingCount: 0,
        challengeComplete: true,
        spokenText: `${say(checked.word)}. ${recap}`,
        _say: { kind: 'correct', word: checked.word },
        _recap: recap,
      };
    }

    return {
      status: 'correct',
      word: checked.word,
      remainingCount: this.state.remainingCount,
      foundCount: this.state.foundCount,
      spokenText: spoken.correct(checked.word, this.state.remainingCount),
      _say: { kind: 'correct', word: checked.word },
    };
  }

  // Credits in this batch that the transcript clearly contradicts, or null.
  _findUnbacked(credits) {
    if (!credits.length || this.state.awaitingAdvance) return null;
    const transcript = this._userTextSinceReopen();
    const drop = unbackedCredits(credits.map((c) => c.args || {}), transcript, this.state.current.targets, this.state.completedWords);
    if (!drop.length) return null;
    this._log('guard', `transcript "${transcript}" doesn't back ${drop.join(', ')}; not credited`);
    return drop;
  }

  // Several guesses answered together get one reply ("Terrain and trainer. One left.")
  // instead of one per word with its own count. The combined text goes on the last spoken
  // response; the others are emptied (the prompt says to say nothing for empty spokenText).
  _combineGuessReplies(results) {
    const spokenIdx = results.map((r, i) => (r && r._say && r.spokenText ? i : -1)).filter((i) => i >= 0);
    if (spokenIdx.length < 2) return;
    const recap = results.find((r) => r?._recap)?._recap || '';
    // Gemini sometimes reports one word twice: credited as TAGINES and also "I heard tejanos".
    // More results than words in the transcript means some are repeats; drop "I heard" first.
    let items = spokenIdx.map((i) => results[i]._say);
    const spokenWords = words(this._userTextSinceReopen()).length;
    while (spokenWords && items.length > spokenWords) {
      const j = items.map((x) => x.kind).lastIndexOf('misheard');
      if (j < 0) break;
      items = items.filter((_, k) => k !== j);
    }
    const text = batchText(items, this.state.remainingCount, recap);
    for (const i of spokenIdx) results[i].spokenText = '';
    results[spokenIdx[spokenIdx.length - 1]].spokenText = text;
    this._log('tool', `combined reply: ${text}`);
  }

  // The tail of Gemini's own reply leaking back in just after playback (speaker delay
  // longer than the gate's tail): the one positive sign of echo.
  _repeatsReply(text) {
    if (performance.now() - this._lastPlayingAt > ECHO_WINDOW_MS) return false;
    const tail = new Set(words(this._replyText).slice(-3));
    const heard = words(text);
    return heard.length > 0 && heard.every((x) => tail.has(x));
  }

  // For "I heard ..." reports only: a scrap too short to be worth answering, or echo.
  _isEchoFragment(text) {
    return normWord(text).length < 3 || this._repeatsReply(text);
  }

  // What the user said since the mic last reopened, per Gemini's input transcription.
  _userTextSinceReopen() {
    const from = Math.max(this._lastPlayingAt + this._tailMs, this._consumedAt);
    return this._userChunks.filter((c) => c.t >= from).map((c) => c.text).join(' ').trim();
  }

  _inEchoWindow() {
    return performance.now() - (this._lastPlayingAt + this._tailMs) <= ECHO_WINDOW_MS;
  }

  // Decide whether a tool call that claims a guess is really echo: only when, just after a
  // reply, the transcript repeats that reply's last words. An empty, short or garbled
  // transcript ("2616" for "antisex sextain") is no evidence either way, so the guess stands.
  // Every call in one batch sees the same transcript; it is marked judged afterwards.
  _guessLooksLikeEcho(tool) {
    const now = performance.now();
    const msSinceReopen = Math.round(now - (this._lastPlayingAt + this._tailMs));
    const text = this._userTextSinceReopen();
    const echo = this._inEchoWindow() && !!text && this._repeatsReply(text);
    console.log('GeminiDrill: guess check', { tool, msSinceReopen, transcript: text, echo });
    this._log('guard', `${echo ? 'ECHO, ignored' : 'ok'}: ${tool}, ${msSinceReopen} ms after mic reopened, transcript "${text}"`);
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
    // A command Gemini reported as a wrong guess.
    const said = this._userTextSinceReopen();
    if (soundsLikePause(said)) return this._handlePause();
    if (soundsLikeRedo(said)) return this._handleRestartChallenge();
    if (this.state.awaitingAdvance) return { status: 'ignored', spokenText: '' };
    if (soundsLikeHint(said) || soundsLikeHint(text)) return this._hintFromGuess();
    const w = normWord(text);
    // Gemini sometimes reports a real target here; score it like any guess.
    if (this.state.current.targets.has(w)) return this._handleWordFound(w, w);
    this._emitUiUpdate({ heardText: text });
    // A real anagram of the rack is a wrong answer; anything else is most likely a mishearing.
    const anagram = isRackAnagram(w, this.state.current.targets);
    const spokenText = anagram ? spoken.notInSet(w) : spoken.misheard(text);
    return { status: 'ok', heard: text, spokenText, _say: anagram ? { kind: 'notInSet', word: w } : { kind: 'misheard', word: text } };
  }

  _handleEndChallenge(reason) {
    const normalized = String(reason || 'other').trim().toLowerCase() || 'other';
    if (this.state.awaitingAdvance) {
      return { status: 'ok', awaitingAdvance: true, spokenText: spoken.waitingForReady() };
    }
    // Ending (or skipping) loses the challenge, so it needs the user's own words to say so.
    const said = this._userTextSinceReopen();
    if (!soundsLikeEnding(said)) return this._refuseCommand(`end_challenge (${normalized})`, said);
    if (normalized === 'skip') {
      return this._handleAdvanceToNextChallenge(true);
    }
    const spokenText = this._beginRecap(normalized);
    return { status: 'ok', reason: normalized, awaitingAdvance: true, spokenText };
  }

  // A command tool call (end, redo, pause) without the user's own words for it. If the words
  // are for a different command (Gemini may still take "quit" for ending), do that one;
  // otherwise what they said is treated as a guess. Each handler only comes here when its
  // own check fails, so this can't loop.
  _refuseCommand(what, said) {
    if (soundsLikePause(said)) return this._handlePause();
    if (soundsLikeRedo(said)) return this._handleRestartChallenge();
    if (soundsLikeEnding(said)) return this._handleEndChallenge(/\bSKIP\b/i.test(said) ? 'skip' : 'give_up');
    this._log('guard', `${what} refused: transcript "${said}"`);
    if (!said) return { status: 'not_done', challengeEnded: false, spokenText: "Sorry, I didn't catch that." };
    return { ...this._handleIncorrectGuess(said), challengeEnded: false };
  }

  // "Redo" / "do over": clear this challenge (found words, hints, recap) and announce it
  // again on a fresh session, as a new challenge would be.
  _handleRestartChallenge() {
    const said = this._userTextSinceReopen();
    if (!soundsLikeRedo(said)) return this._refuseCommand('restart_challenge', said);
    if (this._advancing) return { status: 'ignored', spokenText: '' };
    this._lastReveal = null;
    return this._switchChallenge(() => this.state.restartCurrent(), 'Starting over…');
  }

  // "Stop" / "pause" / "quit": say so, then pause as the Pause button does.
  _handlePause() {
    const said = this._userTextSinceReopen();
    if (!soundsLikePause(said)) return this._refuseCommand('pause_drill', said);
    setTimeout(() => this._pauseAfterReply('Paused. Tap Resume to continue.'), 0);
    return { status: 'ok', paused: true, spokenText: spoken.pausing() };
  }

  _handleAdvanceToNextChallenge(force = false) {
    if ((!this.state.awaitingAdvance && !force) || this._advancing) {
      return { status: 'ignored' };
    }
    return this._switchChallenge(() => this.state.next(), 'Initializing…');
  }

  // Close this challenge's session, update the state, and open a fresh session that
  // announces the (new or restarted) challenge.
  _switchChallenge(updateState, statusText) {
    this._advancing = true;
    setTimeout(async () => {
      try {
        this._closeSession();
        updateState();
        this._emitUiUpdate({ statusText, clearHeard: true });
        await this._openSession();
        this._advancing = false;
      } catch (err) {
        this._advancing = false;
        this._log('conn', `challenge switch failed: ${err.message}`);
        // The state has already changed; reconnecting announces the challenge.
        this._reconnect('challenge switch failed');
      }
    }, 0);
    return { status: 'ok', advancing: true, spokenText: '' };
  }

  // A guess tool call whose transcript is a lone "hint" soundalike: give the hint once per
  // batch; any other call in the batch says nothing.
  _hintFromGuess() {
    if (this._batchHintGiven) return { status: 'ignored', spokenText: '' };
    this._batchHintGiven = true;
    this._log('guard', `transcript "${this._userTextSinceReopen()}" sounds like "hint": giving a hint`);
    return { ...this._requestHint(), note: 'The user asked for a hint.' };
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
    this._resetIdle();
    // Mid-reconnect there's no session to speak the hint; don't advance the hint state.
    if (this._reconnecting || !this._session) return;
    if (this.state.awaitingAdvance) {
      this._session?.sendText('We are still waiting after the recap. Briefly remind the user to say ready when they want the next challenge.');
      return;
    }

    const hintResult = this._requestHint();
    if (!hintResult || hintResult.status !== 'ok') return;
    this._log('tool', `hint button -> ${hintResult.kind}`);
    this._session?.sendText(`The user pressed the hint button. This is not a guess: do not call any tool. Say exactly this and nothing else: "${hintResult.spokenText}"`);
  }

  async doSkip() {
    this._resetIdle();
    if (this.state.awaitingAdvance || this._reconnecting) return;
    this._log('tool', 'skip button');
    this._handleAdvanceToNextChallenge(true);
  }
}
