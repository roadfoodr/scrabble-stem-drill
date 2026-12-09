# Scrabble Bingo Stem Drill

A voice-interactive drill for competitive Scrabble players. Given a 6-letter stem plus a letter, recall all valid 7-letter bingo words in that bucket -- entirely hands-free.

Powered by [Gemini 4 Live](https://ai.google.dev/gemini-api/docs/models/gemini-4-live) for real-time conversational voice, with native Web Speech API fallback for offline use.

## How it works

1. Tap **Start** -- Gemini announces a stem + letter (e.g. "TISANE plus G")
2. Say the bingos you can think of -- as whole words or spelled letter by letter, one at a time or several in a row
3. Gemini confirms each word and tells you how many remain; found words appear on screen as you go
4. Say **hint** (or tap Hint) for progressive help about one randomly chosen word you haven't found: its definition and its first two letters (in random order), then a pattern like "R blank T blank blank N S", then the word itself (which counts as missed). When the definition nearly says the word ("one that stains"), it comes after the pattern instead. The recap lists every word with its definition
5. When you find the last word -- or say **I give up** / **finish** -- you get a recap of found vs. missed words; say **ready** to continue
6. Say **skip** to move on immediately, **repeat** to hear the prompt again, **redo** (or **do over**, **start over**) to clear the current challenge and start it again
7. Tap **Pause**, or say **pause** / **stop** / **quit**, to tear down the session; **Resume** picks up exactly where you left off

## Stems included

- **TISANE** (24 letters, 73 words)
- **SATIRE** (18 letters, 73 words)
- **RETINA** (17 letters, 56 words)

59 challenges and 202 bingo words total, presented in shuffled order.

## Architecture

```
iPhone Safari  -->  Cloudflare Pages Function (/ws)  -->  Gemini Live API
                    (WebSocket proxy + API key)
```

- Static HTML/JS/CSS served by Cloudflare Pages (no build step)
- `functions/ws.js` proxies the WebSocket bidirectionally and injects the API key server-side
- Client captures mic audio as PCM 16kHz, streams it to Gemini, and plays back 24kHz audio responses

### Hybrid Gemini design

Gemini handles the conversation; the client owns the game.

- **One Gemini session per challenge.** Each stem+letter gets a fresh session whose prompt holds only that challenge's target words and progress. The client closes it and opens the next one when the drill advances.
- **Gemini listens and talks.** It recognizes obscure Scrabble words in the context of the target list and gives spoken feedback, hints, and recaps.
- **The client is authoritative.** Gemini reports what it heard through tool calls (`mark_word_found`, `report_incorrect_guess`, `request_hint`, `end_challenge`, `advance_to_next_challenge`). `DrillState` validates each word, generates hints, and decides when a challenge ends, and the tool responses tell Gemini what to say.

### Speaker echo (car audio)

- **Half-duplex mic.** While Gemini's reply is queued or playing, plus 450 ms, the mic sends silence instead of audio, so Gemini doesn't hear and score its own words. You can't talk over a reply; the Hint and Skip buttons still work.
- **Echo guard.** If the speaker delay is longer than that tail, the end of a reply leaks back in. A guess that arrives within 3 s of the mic reopening is ignored when Gemini's transcript of what you said only repeats the reply's last words ("left"). An empty or garbled transcript is no evidence either way, so the guess stands.
- **Transcript check.** Gemini judges guesses from the audio; its transcript is a rougher second opinion ("2616" for "antisex sextain"). It can only block a credit when it has real words and none of them resembles the credited word, with each spoken word backing at most one credit.
- **Runaway replies** are cut after 25 s of audio.

### Connection and phone behaviour

- **Reconnect.** A dropped socket or a server goAway resumes the Gemini session (session resumption), or opens a fresh one from the drill state. Offline mode is the last resort.
- **Screen wake lock** while drilling; **pauses** when the app goes to the background and after 4 quiet minutes ("Pausing. Tap resume when you're back.").

### URL options

| Option | Effect |
|---|---|
| `?debug=1` | On-screen log: what Gemini heard and said, tool calls, echo-guard decisions, connection events. `window.__drill` is the live controller. |
| `?tail=ms` | Mic mute after a reply ends (default 450). Raise it if the app still hears itself. |
| `?vad=ms`, `?eos=low` or `?eos=high` | Gemini's end-of-speech silence and sensitivity (default: Gemini's own). |
| `?idle=seconds` | Quiet time before pausing (default 240, `0` turns it off). |
| `?nointerrupt=1` | Gemini ignores speech that starts while it is still generating. |

See [PLANNING/development-recap.md](PLANNING/development-recap.md) for the full design and history.

## Setup

1. Clone this repo
2. Create a [Google AI Studio](https://aistudio.google.com/apikey) API key with Gemini Live access
3. Deploy to Cloudflare Pages (no build command, output directory is `/`)
4. Set the secret: `wrangler pages secret put GEMINI_API_KEY --project-name <your-project>`
5. Open on your phone and tap Start

See [PLANNING/deployment-guide.md](PLANNING/deployment-guide.md) for detailed instructions and [PLANNING/local-debug.md](PLANNING/local-debug.md) for running locally.

## Project structure

```
index.html              Entry point and UI
debug/
  ws-debug.html         Local text-only WS debug page
  ws-debug.js           Text-only WebSocket probe UI
js/
  main.js               Mode switching, pause/resume, wake lock, idle/background pause, debug panel
  gemini-drill.js       Gemini mode controller (sessions, reconnect, mic gate, echo guard, tool handlers)
  gemini-session.js     WebSocket + Gemini Live protocol, tool declarations, session resumption
  system-prompt.js      Per-challenge Gemini prompt builder
  guess-check.js        Rack-anagram check and the text Gemini is told to speak
  state.js              DrillState: queue, validation, hints, recap, save/restore
  data.js               Stem/letter/word data
  audio-context.js      One shared AudioContext, unlocked in the Start tap
  audio-capture.js      Mic -> PCM 16kHz (echo cancellation on)
  audio-playback.js     PCM 24kHz -> speaker
  offline-fallback.js   Native Web Speech fallback
  fuzzy-match.js        Levenshtein matching (offline)
functions/
  ws.js                 Cloudflare Pages Function (WS proxy)
tests/
  guess-check.test.mjs  node --test tests/guess-check.test.mjs
archived/
  word-drill.html       Original v1 prototype (reference)
PLANNING/               Design recap, deployment and debug guides
  old/                  Superseded plans and notes
```

## Offline mode

If Gemini fails to connect, or disconnects and can't reconnect, the app switches to native browser speech APIs, keeping your progress. Offline mode uses the same hints, recap, and "ready" flow, plus:
- Automatic mic re-open after each response (no button taps)
- Fuzzy matching against the known word set (Levenshtein distance <= 2)
- Batch input parsing (say multiple words, each evaluated independently)

It stays offline until you Pause and Resume, which retries Gemini.
