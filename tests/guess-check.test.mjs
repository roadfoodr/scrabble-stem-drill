import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchText, checkGuess, hintText, recapText, soundsLikeEnding, soundsLikeHint, soundsLikePause, soundsLikeRedo, speakableDefinition, spoken, unbackedCredits } from '../js/guess-check.js';
import { DATA, DEFINITIONS, GIVEAWAY_DEFINITIONS } from '../js/data.js';
import { DrillState } from '../js/state.js';

const D = new Set(DATA.SATIRE.D);   // has STAIDER, not STAIRED
const G = new Set(DATA.TISANE.G);

test('a rack anagram that is not a target is rejected, not credited as a neighbour', () => {
  assert.deepEqual(checkGuess('STAIDER', 'STAIRED', D), { word: 'STAIRED', rejected: true });
  assert.deepEqual(checkGuess('STAIDER', 'staired', D), { word: 'STAIRED', rejected: true });
});

test("Gemini's match stands when what it heard is a mishearing, not a rack anagram", () => {
  assert.deepEqual(checkGuess('STAIDER', 'STAIDOR', D), { word: 'STAIDER', rejected: false });
  assert.deepEqual(checkGuess('STAIDER', 'STAID', D), { word: 'STAIDER', rejected: false });
  assert.deepEqual(checkGuess('STAIDER', '', D), { word: 'STAIDER', rejected: false });
  assert.deepEqual(checkGuess('STAIDER', undefined, D), { word: 'STAIDER', rejected: false });
});

test('when what Gemini heard is itself a target, that target is credited', () => {
  assert.deepEqual(checkGuess('EATINGS', 'EASTING', G), { word: 'EASTING', rejected: false });
});

test('spoken text uses lower-case words and spaced letters', () => {
  assert.equal(spoken.correct('SEATING', 6), 'Seating. Six left.');
  assert.equal(spoken.duplicate('SEATING'), 'Seating: already got that one.');
  assert.equal(spoken.hintStart('RETAINS'), 'One starts with R E.');
  assert.equal(spoken.reveal('STAIDER'), 'The word is staider: S T A I D E R.');
});

test('several guesses in one breath get one reply with one count', () => {
  const c = (word) => ({ kind: 'correct', word });
  assert.equal(batchText([c('TERRAIN'), c('TRAINER')], 1), 'Terrain and trainer. One left.');
  assert.equal(batchText([c('TERRAIN'), c('TRAINER')], 0, 'You got all three. Say ready when you are.'),
    'Terrain and trainer. You got all three. Say ready when you are.');
  assert.equal(batchText([c('TERRAIN'), { kind: 'duplicate', word: 'RETRAIN' }], 1), 'Terrain. Already had retrain. One left.');
  assert.equal(batchText([{ kind: 'duplicate', word: 'TERRAIN' }, { kind: 'duplicate', word: 'TRAINER' }], 1),
    'Terrain and trainer: already got those.');
  assert.equal(batchText([c('TERRAIN'), { kind: 'notInSet', word: 'RETRAIN' }, { kind: 'misheard', word: 'train' }], 2),
    'Terrain. Retrain: not in this set. I heard train. Say it again or spell it. Two left.');
});

test('the transcript blocks a credit only when it clearly contradicts it', () => {
  const g = (word, heard = word) => ({ word, heard });
  const ART = ['ARTIEST', 'ARTISTE', 'ATTIRES', 'RATITES', 'STRIATE', 'TASTIER', 'TERTIAS'];
  const HAIR = ['HAIRNET', 'INEARTH', 'THERIAN'];
  const TIS = ['ANTISEX', 'SEXTAIN'];

  // Rough transcripts of real words back their credits.
  assert.deepEqual(unbackedCredits([g('HAIRNET'), g('INEARTH')], 'hernet inearth', HAIR), []);
  assert.deepEqual(unbackedCredits([g('INEARTH')], 'in earth', HAIR), []);
  assert.deepEqual(unbackedCredits([g('ARTIEST'), g('ARTISTE')], 'artiest and artiste', ART), []);

  // Nothing to go on (empty, digits, scraps, spelling): Gemini's credits stand.
  assert.deepEqual(unbackedCredits([g('ANTISEX'), g('SEXTAIN', 'SEXTAN')], '2616', TIS), []);
  assert.deepEqual(unbackedCredits([g('THERIAN')], '', HAIR), []);
  assert.deepEqual(unbackedCredits([g('THERIAN')], 'and', HAIR), []);
  assert.deepEqual(unbackedCredits([g('THERIAN')], 't h e r i a n', HAIR), []);
  assert.deepEqual(unbackedCredits([g('THERIAN')], 'tee aitch ee are eye ay en', HAIR), []);

  // Real words that resemble none of the credits contradict them.
  assert.deepEqual(unbackedCredits([g('THERIAN')], 'okay what', HAIR), ['THERIAN']);

  // One spoken word backs one credit, the closest: "artista" is nearer ARTISTE.
  assert.deepEqual(unbackedCredits([g('ARTIEST'), g('ARTISTE')], 'artista', ART), ['ARTIEST']);
  assert.deepEqual(unbackedCredits([g('HAIRNET'), g('INEARTH'), g('THERIAN')], 'hernet inearth', HAIR), ['THERIAN']);
  // A word already found doesn't take the spoken word from a new one.
  assert.deepEqual(unbackedCredits([g('ARTIEST'), g('ARTISTE')], 'artista', ART, ['ARTISTE']), []);
});

test('a lone hint soundalike is a hint, and a lone "end" does not end the challenge', () => {
  for (const t of ['hint', 'Hint.', 'and', 'end', 'int', 'head']) assert.equal(soundsLikeHint(t), true, t);
  for (const t of ['hint please', 'inearth', 'and therian', '']) assert.equal(soundsLikeHint(t), false, t);
  assert.equal(soundsLikeEnding('end'), false);
  assert.equal(soundsLikeEnding('end challenge'), true);
});

test('a challenge only ends on the user\'s own give-up or skip words', () => {
  for (const t of ['I give up', 'I give up.', "I'm done", 'finish', "that's all", 'move on', 'skip', 'next one', 'end challenge', 'skip this one']) {
    assert.equal(soundsLikeEnding(t), true, t);
  }
  for (const t of ['inertia', 'nitrate', 'retained', 'intreat', 't a i n t e r', 'hint', '', 'tender', 'pending', 'pastor']) {
    assert.equal(soundsLikeEnding(t), false, t);
  }
});

test('redo and pause are their own commands; "stop" no longer ends a challenge', () => {
  for (const t of ['redo', 'Re-do.', 'do over', "let's do it over", 'start over', 'restart', 'reset']) assert.equal(soundsLikeRedo(t), true, t);
  for (const t of ['retained', 'redone', 'hint', '', 'pause']) assert.equal(soundsLikeRedo(t), false, t);
  for (const t of ['stop', 'Pause.', 'paws', 'quit', 'please stop', "I quit"]) assert.equal(soundsLikePause(t), true, t);
  for (const t of ['pastor', 'quite', 'stoping', 'redo', '']) assert.equal(soundsLikePause(t), false, t);
  for (const t of ['stop', 'quit', 'redo']) assert.equal(soundsLikeEnding(t), false, t);
});

test('restarting a challenge clears found words, hints and recap, and keeps the challenge', () => {
  const s = new DrillState();
  s.buildQueue();
  s.loadPrompt(3);
  const { stem, letter } = s.current;
  const [w1, w2] = s.allWords;
  s.markFound(w1);
  s.advanceHint();
  s.beginChallengeEnd('give_up');
  s.restartCurrent();
  assert.deepEqual([s.current.stem, s.current.letter, s.idx], [stem, letter, 3]);
  assert.deepEqual([s.foundCount, s.current.hintLevel, s.awaitingAdvance], [0, 0, false]);
  if (w2) assert.equal(s.markFound(w2), 'correct');
});

test('every word has a definition; the give-away list only names drill words', () => {
  const words = new Set(Object.values(DATA).flatMap((l) => Object.values(l).flat()));
  for (const w of words) assert.ok(DEFINITIONS[w]?.trim(), `definition for ${w}`);
  for (const w of GIVEAWAY_DEFINITIONS) assert.ok(words.has(w), `${w} is a drill word`);
});

test('hint ladder: definition and letters in either order, then pattern, then the word', () => {
  const ladder = (bucket, rolls) => {
    const s = new DrillState();
    let i = 0;
    s.random = () => rolls[i++ % rolls.length];
    s.queue = [bucket];
    s.loadPrompt(0);
    return s;
  };
  // TISANE + E has one word, ETESIAN (definition not a give-away). Roll 0.9: letters first.
  let s = ladder({ stem: 'TISANE', letter: 'E' }, [0, 0.9]);
  assert.deepEqual([1, 2, 3, 4].map(() => s.advanceHint().kind), ['letters', 'definition', 'pattern', 'reveal']);
  s = ladder({ stem: 'TISANE', letter: 'E' }, [0, 0.1]);
  const first = s.advanceHint();
  assert.deepEqual([first.kind, first.word, hintText(first)], ['definition', 'ETESIAN', 'One of them means: an annually recurring wind.']);
  assert.equal(hintText(s.advanceHint()), 'One starts with E T.');
  // A give-away definition comes third: TISANE + R, roll picks STAINER (index 7 of 9).
  s = ladder({ stem: 'TISANE', letter: 'R' }, [7.5 / 9]);
  const kinds = [1, 2, 3, 4].map(() => s.advanceHint());
  assert.deepEqual(kinds.map((h) => [h.kind, h.word]), [['letters', 'STAINER'], ['pattern', 'STAINER'], ['definition', 'STAINER'], ['reveal', 'STAINER']]);
});

test('hints stay on one word until it is found, and survive pause/resume', () => {
  const s = new DrillState();
  s.random = () => 0.3;            // GENISTA (3rd of 8), definition first
  s.queue = [{ stem: 'TISANE', letter: 'G' }];
  s.loadPrompt(0);
  const h1 = s.advanceHint();
  assert.deepEqual([h1.kind, h1.word], ['definition', 'GENISTA']);
  s.markFound('SEATING');          // another word: the ladder carries on
  const resumed = new DrillState();
  resumed.restore(s.serialize());
  const h2 = resumed.advanceHint();
  assert.deepEqual([h2.kind, h2.word], ['letters', 'GENISTA']);
  resumed.markFound('GENISTA');    // the hinted word: next hint starts on a fresh word
  resumed.random = () => 0;        // EASTING, whose definition is a give-away
  assert.deepEqual([resumed.advanceHint().kind, resumed.current.hintPlan.word], ['letters', 'EASTING']);
});

test('definitions are read without brackets or a leading dash', () => {
  assert.equal(speakableDefinition('aigrette (a tuft of feathers worn as a head ornament)'), 'aigrette, a tuft of feathers worn as a head ornament');
  assert.equal(speakableDefinition("— used to toast one's health"), "used to toast one's health");
  assert.equal(speakableDefinition('to emit tears (drops of saline liquid); to pull apart'), 'to emit tears, drops of saline liquid; to pull apart');
});

test('recap reads every word, then the shorter of missed / got', () => {
  const r = recapText({ reason: 'give_up', allWords: ['EASTING', 'SEATING', 'TEASING'], foundWords: ['SEATING'], remainingWords: ['EASTING', 'TEASING'] });
  assert.equal(r, 'You found one of three. The words are easting, seating, and teasing. You got seating. Say ready when you are.');
});
