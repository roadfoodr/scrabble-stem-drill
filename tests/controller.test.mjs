import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DrillController } from '../js/drill-controller.js';
import { DrillState } from '../js/state.js';
import { DATA, DEFINITIONS, GIVEAWAY_DEFINITIONS } from '../js/data.js';
import { speakableDefinition } from '../js/replies.js';

class FakeStt {
  constructor() { this.label = 'fake'; this.paused = false; this.keyterms = null; }
  async start({ keyterms }) { this.keyterms = keyterms; }
  setKeyterms(k) { this.keyterms = k; }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  stop() {}
  say(text) { this.onTranscript({ text, isFinal: true }); }
}

class FakeTts {
  constructor() { this.label = 'fake'; this.spoken = []; }
  async speak(t) { this.spoken.push(t); }
  cancel() {}
}

class FakeChat {
  constructor() { this.label = 'fake'; this.calls = []; }
  async reply(args) { this.calls.push(args); args.onSentence('A slow-cooked stew.'); return 'A slow-cooked stew.'; }
}

function setup({ chat = new FakeChat() } = {}) {
  const state = new DrillState();
  state.random = () => 0.9;   // hints pick TEASING (last of G), whose definition is a give-away
  state.queue = [{ stem: 'TISANE', letter: 'G' }, { stem: 'TISANE', letter: 'E' }];
  state.loadPrompt(0);
  const stt = new FakeStt(), tts = new FakeTts();
  const c = new DrillController({ state, stt, tts, chat, options: { tailMs: 0, echoWindowMs: 0, idleMs: 60000, graceMs: 0 } });
  return { state, stt, tts, chat, c };
}

const settle = (c) => c._chain.then(() => c._chain);

test('announces the challenge, credits words, confirms with the count', async () => {
  const { stt, tts, c, state } = setup();
  await c.start();
  assert.equal(tts.spoken[0], 'Tisane plus G. Tell me all the bingos.');
  assert.ok(stt.keyterms.includes('seating') && stt.keyterms.includes('ready'));
  assert.equal(stt.paused, false, 'gate reopens after speaking');
  stt.say('seating and teasing');
  await settle(c);
  assert.equal(state.foundCount, 2);
  assert.equal(tts.spoken.at(-1), 'Seating and teasing. Six left.');
  stt.say('seating');
  await settle(c);
  assert.equal(tts.spoken.at(-1), 'Seating: already got that one.');
  c.stop();
});

test('give up -> recap reads every word -> ready advances', async () => {
  const { stt, tts, c, state } = setup();
  await c.start();
  stt.say('easting');
  await settle(c);
  stt.say('I give up');
  await settle(c);
  assert.ok(state.awaitingAdvance);
  const recap = tts.spoken.at(-1);
  for (const w of state.allWords) assert.ok(recap.includes(w.toLowerCase()), `recap mentions ${w}`);
  assert.match(recap, /You found one of eight\./);
  assert.match(recap, /Say ready when you are\.$/);
  stt.say('teasing');          // not honored during recap
  await settle(c);
  assert.ok(state.awaitingAdvance);
  stt.say('ready');
  await settle(c);
  assert.equal(state.current.letter, 'E');
  assert.equal(tts.spoken.at(-1), 'Tisane plus E. Tell me all the bingos.');
  assert.ok(stt.keyterms.includes('etesian'));
  c.stop();
});

test('finding the last word ends the challenge with a recap', async () => {
  const { stt, tts, c, state } = setup();
  state.queue = [{ stem: 'TISANE', letter: 'E' }];
  state.loadPrompt(0);
  await c.start();
  stt.say('etesian');
  await settle(c);
  assert.ok(state.awaitingAdvance);
  assert.equal(tts.spoken.at(-1), 'Etesian. You got it. The word is etesian. Say ready when you are.');
  c.stop();
});

test('hints escalate and the reveal counts as missed', async () => {
  const { tts, c, state } = setup();
  await c.start();
  await c.hint();
  assert.equal(tts.spoken.at(-1), 'One starts with T E.');
  await c.hint();
  assert.match(tts.spoken.at(-1), /^T E [A-Z ]*blank/);
  await c.hint();
  assert.equal(tts.spoken.at(-1), 'One of them means: present participle of tease.', 'a give-away definition comes third');
  await c.hint();
  assert.match(tts.spoken.at(-1), /^The word is teasing: /);
  assert.equal(state.foundWords.length, 0, 'revealed word is not credited as found');
  assert.equal(state.completedWords.length, 1);
  c.stop();
});

test('a plain definition comes first or second, and finding another word keeps the hints', async () => {
  const { stt, tts, c, state } = setup();
  state.random = () => 0.3;     // GENISTA, definition first
  await c.start();
  await c.hint();
  assert.equal(tts.spoken.at(-1), 'One of them means: a shrub with yellow flowers.');
  stt.say('seating');
  await settle(c);
  await c.hint();
  assert.equal(tts.spoken.at(-1), 'One starts with G E.');
  state.random = () => 0.9;     // a fresh word only once GENISTA is found
  stt.say('genista');
  await settle(c);
  state.random = () => 0;       // EASTING (give-away), letters first
  await c.hint();
  assert.equal(tts.spoken.at(-1), 'One starts with E A.');
  c.stop();
});

test('every word has a definition; spoken definitions lose brackets and a leading dash', () => {
  const words = new Set(Object.values(DATA).flatMap((l) => Object.values(l).flat()));
  for (const w of words) assert.ok(DEFINITIONS[w]?.trim(), `definition for ${w}`);
  for (const w of GIVEAWAY_DEFINITIONS) assert.ok(words.has(w), `${w} is a drill word`);
  assert.equal(speakableDefinition('aigrette (a tuft of feathers)'), 'aigrette, a tuft of feathers');
  assert.equal(speakableDefinition("— used to toast one's health"), "used to toast one's health");
});

test('redo restarts the same challenge; it works from the recap too', async () => {
  const { stt, tts, c, state } = setup();
  await c.start();
  stt.say('seating');
  stt.say('hint');
  await settle(c);
  assert.equal(state.foundCount, 1);
  stt.say('do over');
  await settle(c);
  assert.deepEqual([state.current.letter, state.foundCount, state.current.hintLevel], ['G', 0, 0]);
  assert.equal(tts.spoken.at(-1), 'Starting over. Tisane plus G. Tell me all the bingos.');
  assert.equal(stt.paused, false);
  stt.say('teasing');
  stt.say('I give up');
  await settle(c);
  assert.ok(state.awaitingAdvance);
  stt.say('redo');
  await settle(c);
  assert.deepEqual([state.current.letter, state.foundCount, state.awaitingAdvance], ['G', 0, false]);
  c.stop();
});

test('"stop" says it is pausing, keeps the mic closed, and asks the caller to pause', async () => {
  for (const [said, inRecap] of [['stop', false], ['pause', true]]) {
    const { stt, tts, c, state } = setup();
    let pausedWith = null;
    c.onPause = (m) => { pausedWith = m; c.stop(); };
    await c.start();
    stt.say('seating');
    if (inRecap) stt.say('I give up');
    await settle(c);
    stt.say(said);
    await settle(c);
    assert.equal(tts.spoken.at(-1), "Pausing. Tap resume when you're back.");
    assert.equal(pausedWith, 'Paused. Tap Resume to continue.');
    assert.equal(stt.paused, true, 'mic stays closed');
    assert.equal(state.foundCount, 1, 'progress kept for Resume');
    assert.equal(state.awaitingAdvance, inRecap);
  }
});

test('questions go to chat without unfound words; skip advances', async () => {
  const { stt, tts, c, chat, state } = setup();
  await c.start();
  stt.say('what does tagines mean');
  await settle(c);
  assert.equal(chat.calls.length, 1);
  const ctx = chat.calls[0].context;
  assert.equal(ctx.allWords, null, 'remaining words are withheld outside the recap');
  assert.equal(ctx.remainingCount, 8);
  assert.equal(tts.spoken.at(-1), 'A slow-cooked stew.');
  assert.equal(state.foundCount, 0, 'chat never changes state');
  stt.say('skip');
  await settle(c);
  assert.equal(state.current.letter, 'E');
  assert.equal(tts.spoken.at(-1), 'Skipping. Tisane plus E. Tell me all the bingos.');
  c.stop();
});

test('echo of our own speech tail is dropped; a real reply is kept', async () => {
  const { stt, tts, c, state } = setup();
  c.opt.echoWindowMs = 5000;
  await c.start();
  const before = tts.spoken.length;
  stt.say('the bingos');      // tail of "Tell me all the bingos."
  await settle(c);
  assert.equal(tts.spoken.length, before, 'echo dropped silently');
  stt.say('seating');
  await settle(c);
  assert.equal(state.foundCount, 1);
  c.stop();
});

test('TTS failure falls back to the backup provider and keeps progress', async () => {
  const { stt, c, state } = setup();
  const backup = new FakeTts();
  backup.isFallback = true;
  c.tts = { label: 'broken', speak: async () => { throw new Error('down'); }, cancel() {} };
  c._fallbackTts = () => backup;
  await c.start();
  assert.equal(backup.spoken[0], 'Tisane plus G. Tell me all the bingos.');
  stt.say('seating');
  await settle(c);
  assert.equal(state.foundCount, 1);
  assert.equal(backup.spoken.at(-1), 'Seating. Seven left.');
  c.stop();
});

test('a pause between words holds the reply and answers both together', async () => {
  const { stt, tts, c, state } = setup();
  c.opt.graceMs = 40;
  c.opt.maxHoldMs = 1000;
  await c.start();
  const n = tts.spoken.length;
  stt.say('seating');
  await new Promise((r) => setTimeout(r, 20));
  stt.onSpeechStart();                          // player starts the next word within the grace
  await new Promise((r) => setTimeout(r, 120)); // longer than the grace: still holding
  assert.equal(tts.spoken.length, n, 'no reply while the player is still talking');
  stt.say('teasing');
  await new Promise((r) => setTimeout(r, 80));
  await settle(c);
  assert.equal(state.foundCount, 2);
  assert.equal(tts.spoken.at(-1), 'Seating and teasing. Six left.');
  assert.equal(tts.spoken.length, n + 1, 'one combined reply');
  c.stop();
});

test('a command after a guess is still obeyed, in order', async () => {
  const { stt, tts, c, state } = setup();
  c.opt.graceMs = 30;
  await c.start();
  stt.say('seating');
  stt.say('hint');
  await new Promise((r) => setTimeout(r, 80));
  await settle(c);
  assert.equal(state.foundCount, 1);
  assert.match(tts.spoken.at(-1), /^One starts with/);
  c.stop();
});

test('wrong anagram vs mishearing get different replies', async () => {
  const { stt, tts, c, state } = setup();
  state.queue = [{ stem: 'SATIRE', letter: 'D' }];
  state.loadPrompt(0);
  await c.start();
  stt.say('staired');
  await settle(c);
  assert.equal(tts.spoken.at(-1), 'Staired: not in this set.');
  stt.say('staid');
  await settle(c);
  assert.equal(tts.spoken.at(-1), 'I heard staid. Say it again or spell it.');
  stt.say('tirades and staired');
  await settle(c);
  assert.equal(tts.spoken.at(-1), 'Tirades. Staired: not in this set. Six left.');
  assert.equal(state.foundCount, 1);
  c.stop();
});

test('a spelling split by a long pause is stitched together', async () => {
  const { stt, tts, c, state } = setup();
  state.queue = [{ stem: 'SATIRE', letter: 'D' }];
  state.loadPrompt(0);
  await c.start();
  const n = tts.spoken.length;
  stt.say('s t a i');            // flushed on its own (graceMs 0): too short, held back
  await settle(c);
  assert.equal(tts.spoken.length, n, 'nothing said for half a spelling');
  stt.say('d e r');
  await settle(c);
  assert.deepEqual(state.foundWords, ['STAIDER']);
  assert.equal(tts.spoken.at(-1), 'Staider. Six left.');
  c.stop();
});
