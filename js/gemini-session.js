export const MODEL = 'models/gemini-4-live';
// Tool calls arriving within this window are answered as one batch.
const TOOL_BATCH_MS = 120;

function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export class GeminiSession {
  // options.silenceMs / options.endSensitivity tune Gemini's end-of-speech detection
  // (realtimeInputConfig.automaticActivityDetection). Unset means Gemini's default.
  constructor(workerUrl, options = {}) {
    this._workerUrl = workerUrl;
    this._options = options;
    this._ws = null;
    this._setupResolve = null;
    this._setupReject = null;
    // Latest handle for resuming this session on a new connection (Live API session
    // resumption; handles stay valid for about 2 hours).
    this.resumeHandle = options.resumeHandle || null;
    this._ready = false;

    this.onAudio = null;       // (base64: string) => void; '' means flush playback
    this.onText = null;        // (text: string) => void
    this.onToolCall = null;    // (name: string, args: object) => object
    this.onTranscript = null;  // ({ who: 'user' | 'model', text }) => void
    this.onTurnComplete = null; // () => void
    this.onGoAway = null;      // (timeLeft) => void; server will close this connection soon
    this.onBeforeToolCalls = null; // async (functionCalls) => void; may delay the batch
    this.onAfterToolCalls = null;  // (functionCalls, results) => void; may edit results
    this._pendingCalls = [];
    this._batchTimer = null;
    this.onError = null;       // (error: Error) => void
    this.onDisconnect = null;  // (info?: { code: number, reason: string, wasClean: boolean }) => void
  }

  // Open and past setupComplete: nothing may be sent before setup finishes.
  get connected() {
    return this._ready && this._ws?.readyState === WebSocket.OPEN;
  }

  connect(systemPrompt) {
    return new Promise((resolve, reject) => {
      this._setupResolve = resolve;
      this._setupReject = reject;

      try {
        this._ws = new WebSocket(this._workerUrl);
        this._ws.binaryType = 'arraybuffer';
      } catch (e) {
        reject(e);
        return;
      }

      this._ws.onopen = () => {
        console.log('[GeminiSession] socket open', this._workerUrl);
        this._sendSetup(systemPrompt);
      };

      this._ws.onmessage = async (e) => {
        let data;
        if (typeof e.data === 'string') {
          data = e.data;
        } else if (e.data instanceof ArrayBuffer) {
          data = new TextDecoder().decode(e.data);
        } else if (e.data instanceof Blob) {
          data = await e.data.text();
        } else {
          data = String(e.data);
        }
        this._handleMessage(data);
      };

      this._ws.onerror = () => {
        const err = new Error('WebSocket error');
        console.error('[GeminiSession] socket error');
        if (this._setupReject) {
          this._setupReject(err);
          this._setupResolve = null;
          this._setupReject = null;
        }
        this.onError?.(err);
      };

      this._ws.onclose = (e) => {
        console.log('[GeminiSession] socket close', {
          code: e.code,
          reason: e.reason,
          wasClean: e.wasClean,
        });
        if (this._setupReject) {
          this._setupReject(new Error('Connection closed before setup'));
          this._setupResolve = null;
          this._setupReject = null;
        }
        this.onDisconnect?.({
          code: e.code,
          reason: e.reason,
          wasClean: e.wasClean,
        });
      };
    });
  }

  _realtimeInputConfig() {
    // Barge-in stays on (the default). The app mutes the mic while a reply plays, so the
    // user can only cut in once playback stops, e.g. after the runaway-reply guard; with
    // NO_INTERRUPTION a rambling turn ignored the user for 35 s in testing.
    const cfg = {};
    if (this._options.noInterruption) cfg.activityHandling = 'NO_INTERRUPTION';
    const aad = {};
    if (this._options.silenceMs) aad.silenceDurationMs = this._options.silenceMs;
    if (this._options.endSensitivity === 'low') aad.endOfSpeechSensitivity = 'END_SENSITIVITY_LOW';
    if (this._options.endSensitivity === 'high') aad.endOfSpeechSensitivity = 'END_SENSITIVITY_HIGH';
    if (Object.keys(aad).length) cfg.automaticActivityDetection = aad;
    return cfg;
  }

  _sendSetup(systemPrompt) {
    const setup = {
      setup: {
        model: MODEL,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Kore' },
            },
          },
        },
        realtimeInputConfig: this._realtimeInputConfig(),
        // Resumable sessions survive a dropped socket or a server goAway; compression lifts
        // the ~15-minute audio session limit for a long challenge.
        sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
        contextWindowCompression: { slidingWindow: {} },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        tools: [{
          functionDeclarations: [
            {
              name: 'request_hint',
              description: 'Use this silently when the user asks for a hint (or a clue, or help). Say the returned spokenText and nothing else.',
              parameters: {
                type: 'object',
                properties: {},
              },
            },
            {
              name: 'mark_word_found',
              description: 'Use this silently for every guess that is, or sounds like, one of the target words. Never say the tool name aloud. The app checks the guess and returns status "correct", "duplicate", "invalid", "not_credited" or "ignored" with a spokenText; say the spokenText and nothing else. Only "correct" counts. Call it once per word the user said, never several targets for one spoken word.',
              parameters: {
                type: 'object',
                properties: {
                  word: { type: 'string', description: 'The target word you think the user meant, in uppercase' },
                  heard: { type: 'string', description: 'What you literally heard the user say, in uppercase, even if it is not a target or not a real word' },
                },
                required: ['word', 'heard'],
              },
            },
            {
              name: 'report_incorrect_guess',
              description: 'Use this silently when the user gives a guess that does not sound like any target word. Never say the tool name aloud. Say the returned spokenText and nothing else.',
              parameters: {
                type: 'object',
                properties: {
                  heard: { type: 'string', description: 'The word or short phrase you believe the user said' },
                },
                required: ['heard'],
              },
            },
            {
              name: 'end_challenge',
              description: 'Use this silently when the user gives up or wants to finish the challenge, or says skip. Not for stop, pause or quit (pause_drill) or redo (restart_challenge). Reason "skip" goes straight to the next challenge; other reasons return a recap spokenText to read, then the app waits for the user to say ready.',
              parameters: {
                type: 'object',
                properties: {
                  reason: { type: 'string', description: 'Why the challenge is ending: skip, give_up, finish, or other short reason' },
                },
                required: ['reason'],
              },
            },
            {
              name: 'restart_challenge',
              description: 'Use this silently when the user says redo, do over, start over or restart. The app clears this challenge\'s found words and hints and announces the same challenge again. Say nothing yourself.',
              parameters: {
                type: 'object',
                properties: {},
              },
            },
            {
              name: 'pause_drill',
              description: 'Use this silently when the user says stop, pause or quit. The app pauses the drill, as the Pause button does. Say the returned spokenText and nothing else.',
              parameters: {
                type: 'object',
                properties: {},
              },
            },
            {
              name: 'advance_to_next_challenge',
              description: 'Use this silently after the user says ready, continue, next, or another clear affirmative response while recap mode is active.',
              parameters: {
                type: 'object',
                properties: {},
              },
            },
          ],
        }],
      },
    };
    if (!Object.keys(setup.setup.realtimeInputConfig).length) delete setup.setup.realtimeInputConfig;
    console.log('[GeminiSession] send setup', setup.setup.realtimeInputConfig || '(default input config)');
    this._ws.send(JSON.stringify(setup));
  }

  _handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Setup complete
    if (msg.setupComplete) {
      console.log('[GeminiSession] setupComplete');
      this._ready = true;
      if (this._setupResolve) {
        this._setupResolve();
        this._setupResolve = null;
        this._setupReject = null;
      }
      return;
    }

    const sc = msg.serverContent;

    // Server content (audio and/or text)
    if (sc?.modelTurn?.parts) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData?.data) {
          this.onAudio?.(part.inlineData.data);
        }
        if (part.text) {
          this.onText?.(part.text);
        }
      }
    }

    if (sc?.inputTranscription?.text) this.onTranscript?.({ who: 'user', text: sc.inputTranscription.text });
    if (sc?.outputTranscription?.text) this.onTranscript?.({ who: 'model', text: sc.outputTranscription.text });

    // Interruption -- server signals it cut off its own output
    if (sc?.interrupted) {
      // Caller should flush audio playback
      this.onAudio?.(''); // empty string signals flush
    }

    if (sc?.turnComplete) this.onTurnComplete?.();

    // Tool calls (function calling)
    // Several words in one breath come back as several calls. Collect calls arriving within a
    // short window and answer them as one batch, so the reply can cover them together.
    if (msg.toolCall?.functionCalls) {
      this._pendingCalls.push(...msg.toolCall.functionCalls);
      if (!this._batchTimer) this._batchTimer = setTimeout(() => this._flushToolCalls(), TOOL_BATCH_MS);
    }

    if (msg.sessionResumptionUpdate) {
      const u = msg.sessionResumptionUpdate;
      if (u.resumable && u.newHandle) this.resumeHandle = u.newHandle;
    }

    // Go away -- the server will close this connection soon.
    if (msg.goAway) {
      console.log('[GeminiSession] goAway', msg.goAway);
      if (this.onGoAway) this.onGoAway(msg.goAway.timeLeft);
      else this.disconnect();
    }
  }

  // The caller may hold a batch briefly (onBeforeToolCalls returns a promise), e.g. to let
  // a transcript that Gemini sends after its tool call arrive; other messages keep flowing.
  // The calls in one batch are then answered together, in one toolResponse.
  async _flushToolCalls() {
    const functionCalls = this._pendingCalls;
    this._pendingCalls = [];
    this._batchTimer = null;
    if (!functionCalls.length) return;
    try { await this.onBeforeToolCalls?.(functionCalls); } catch {}
    // Run the whole batch synchronously, so every call in it sees the same app state.
    const results = functionCalls.map((fc) => {
      console.log('[GeminiSession] toolCall', { name: fc.name, id: fc.id, args: fc.args || {} });
      try {
        return this.onToolCall?.(fc.name, fc.args || {}) || { status: 'ok' };
      } catch (error) {
        return { status: 'error', message: error instanceof Error ? error.message : String(error) };
      }
    });
    // The caller may rewrite the batch's spoken text (one reply for several words).
    try { this.onAfterToolCalls?.(functionCalls, results); } catch {}
    // Keys starting with "_" are app-internal; Gemini doesn't see them.
    const clean = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('_')));
    this._ws?.send(JSON.stringify({
      toolResponse: {
        functionResponses: functionCalls.map((fc, i) => ({ id: fc.id, name: fc.name, response: clean(results[i]) })),
      },
    }));
  }

  // pcm: ArrayBuffer of 16 kHz mono linear16.
  sendAudio(pcm) {
    if (!this.connected) return;
    this._ws.send(JSON.stringify({
      realtimeInput: {
        audio: {
          data: bufferToBase64(pcm),
          mimeType: 'audio/pcm;rate=16000',
        },
      },
    }));
  }

  sendText(text) {
    if (!this.connected) return;
    console.log('[GeminiSession] send text', text);
    this._ws.send(JSON.stringify({
      realtimeInput: {
        text,
      },
    }));
  }

  disconnect() {
    // Calls still waiting for their batch belong to a session that is going away.
    clearTimeout(this._batchTimer);
    this._batchTimer = null;
    this._pendingCalls = [];
    if (this._ws) {
      // An explicit 1000 so the proxy can pass the close on to Gemini.
      try { this._ws.close(1000, 'client'); } catch {}
      this._ws = null;
    }
  }
}
