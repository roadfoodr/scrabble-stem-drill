# Scrabble Bingo Stem Drill

A voice-interactive drill for competitive Scrabble players. Given a 6-letter stem plus a letter, recall all valid 7-letter bingo words in that bucket -- entirely hands-free, built for use in the car.

This is **v3**: Deepgram speech recognition and voice, a deterministic drill run by code, and Claude Haiku for off-script questions. The previous Gemini Live version (v2.1) lives on the `v2-gemini` branch.

## How it works

1. Tap **Start** -- the app announces a stem + letter ("Tisane plus G. Tell me all the bingos.")
2. Say the bingos you can think of -- whole words or spelled letter by letter, one at a time or several in one breath
3. Each correct word is confirmed with how many remain ("Seating and teasing. Six left."); found words appear on screen
4. Say **hint** (or tap Hint) for progressive help about one randomly chosen word you haven't found: its definition and its first two letters (in random order), then a pattern like "R blank T blank blank N S", then the word itself (which counts as missed). When the definition nearly says the word ("one that stains"), it comes after the pattern instead. The recap lists every word with its definition
5. When you find the last word -- or say **I give up** / **finish** -- the app reads every valid word and the ones you missed; say **ready** to continue
6. Say **skip** to move on immediately, **repeat** to hear the prompt again, **redo** (or **do over**, **start over**) to clear the current challenge and start it again
7. Ask anything else ("what does tagines mean?") and get a short spoken answer. It never gives away unfound words
8. Tap **Pause**, or say **pause** / **stop** / **quit**, any time; **Resume** picks up exactly where you left off. The drill also pauses itself after 4 quiet minutes or when the screen turns off (it holds a wake lock while running)

## Stems included

- **TISANE** (24 letters, 73 words)
- **SATIRE** (18 letters, 73 words)
- **RETINA** (17 letters, 56 words)

59 challenges and 202 bingo words total, presented in shuffled order.

## Architecture

```
iPhone Safari
  mic -> [echo gate] -> /stt  (Pages Function WS proxy) -> Deepgram Nova-3 streaming, keyterms = the challenge's words
                                   | final transcripts
                                   v
               DrillController: echo filter -> parse -> DrillState (code decides everything)
                 |- guess / command -> templated reply text
                 '- question        -> /chat (Pages Function) -> Claude Haiku 5.5 (streamed)
  speaker <- /tts (Pages Function) <- Deepgram Flux TTS, voice Elise (streamed PCM)
```

- Static HTML/JS served by Cloudflare Pages (no build step). API keys stay in Pages Functions.
- **Echo control:** while the app speaks, the mic stream is replaced by silence, plus a 450 ms tail; transcripts that repeat the end of the app's own speech are dropped; the mic asks for echo cancellation.
- **Fallback:** if Deepgram STT or TTS fails, that piece switches to the browser's own speech recognition or voice, keeping progress. The status pill turns amber.
- **Providers are swappable** (`js/providers/`), selectable per session by query string:
  - `?sttmodel=flux` (Deepgram Flux instead of Nova-3), `?stt=webspeech`, `?stt=inject` (no mic; type `__drillSay("seating")` in the console)
  - `?tts=gemini` (Gemini TTS, voice Kore, ~2 s slower), `?tts=webspeech`, `?voice=hannah`
  - `?chat=none`
  - Tuning: `?grace=900` (ms to wait for more words before replying), `?endpointing=400` (Nova-3 pause that ends an utterance), `?debug=1` (on-page log of what was heard and said)
- **Pacing:** the app waits about a second after you stop before replying, and keeps waiting while you start another word, so you can list several words with pauses and get one combined confirmation.

## Setup

1. Clone this repo
2. Get API keys: Deepgram (STT + TTS), Anthropic (chat), optionally Google AI Studio (Gemini TTS)
3. Deploy to Cloudflare Pages (no build command, output directory is `/`)
4. Set the secrets: `wrangler pages secret put DEEPGRAM_API_KEY --project-name <project>` (and `ANTHROPIC_API_KEY`, optionally `GEMINI_API_KEY`). Add `--env preview` for preview branches
5. Open on your phone and tap Start

Local: copy `.dev.vars.example` to `.dev.vars`, fill in the keys, run `npx wrangler pages dev .` and open `http://127.0.0.1:8788/`.

## Tests

```
node --test tests/utterance.test.mjs tests/controller.test.mjs
```

Parser and controller tests run in Node with fake providers (no network, no mic).

## Project structure

```
index.html                 Entry point and UI
js/
  main.js                  UI rendering, start/pause/resume, wake lock
  drill-controller.js      Provider-agnostic drill loop: gating, echo filter, routing, fallback, idle
  utterance.js             Transcript parsing: commands, guesses, spelled words, fuzzy matching
  replies.js               Templated spoken replies
  state.js                 DrillState: queue, validation, hints, recap, save/restore
  data.js                  Stem/letter/word data
  audio-context.js         Shared AudioContext, unlocked in the Start tap
  audio-capture.js         Mic -> 16 kHz PCM chunks
  audio-playback.js        Gapless PCM playback with a drained() promise
  fuzzy-match.js           Levenshtein distance
  providers/
    index.js               Registry + query-string overrides
    deepgram-stt.js        Deepgram streaming STT (Nova-3 / Flux) via /stt
    remote-tts.js          Deepgram / Gemini TTS via /tts, with cache
    anthropic-chat.js      Claude Haiku via /chat
    webspeech-stt.js       Browser speech recognition (fallback)
    webspeech-tts.js       Browser speech synthesis (fallback)
    inject-stt.js          Typed transcripts for testing
functions/
  stt.js                   WS proxy to Deepgram STT (adds DEEPGRAM_API_KEY)
  tts.js                   TTS proxy (Deepgram or Gemini), returns PCM
  chat.js                  Anthropic Messages proxy; builds the system prompt server-side
tests/                     node:test suites
```
