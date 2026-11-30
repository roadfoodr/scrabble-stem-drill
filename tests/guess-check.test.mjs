import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchText, checkGuess, overCredited, recapText, soundsLikeEnding, soundsLikeHint, spoken, transcriptSupports } from '../js/guess-check.js';
import { DATA } from '../js/data.js';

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

test('one spoken word credited as two targets keeps only the closest', () => {
  const T = ['ARTIEST', 'ARTISTE', 'ATTIRES', 'RATITES', 'STRIATE', 'TASTIER', 'TERTIAS'];
  const g = (word) => ({ word, heard: word });
  // "artista" is one edit from ARTISTE, two from ARTIEST: ARTIEST is dropped.
  assert.deepEqual(overCredited([g('ARTIEST'), g('ARTISTE')], 'artista', T), ['ARTIEST']);
  assert.deepEqual(overCredited([g('ARTIEST'), g('ARTISTE')], 'artiest', T), ['ARTISTE']);
  // A tie goes to Gemini's order: the later one is dropped.
  assert.deepEqual(overCredited([g('ATTIRES'), g('RATITES')], 'zzzzzzz', T), ['RATITES']);
  // Two words said: both stand.
  assert.deepEqual(overCredited([g('ARTIEST'), g('ARTISTE')], 'artiest and artiste', T), []);
  // One of the two already found: only one new credit.
  assert.deepEqual(overCredited([g('ARTIEST'), g('ARTISTE')], 'artista', T, ['ARTISTE']), []);
  // Spelled letters or no transcript: can't count words, leave it alone.
  assert.deepEqual(overCredited([g('ARTIEST'), g('ARTISTE')], 'a r t i e s t', T), []);
  assert.deepEqual(overCredited([g('ARTIEST'), g('ARTISTE')], '', T), []);
});

test('a credit needs something like the word in the transcript', () => {
  // The bug: "hint" transcribed as "and", and Gemini re-sent THERIAN.
  assert.equal(transcriptSupports('THERIAN', 'and'), false);
  assert.equal(transcriptSupports('THERIAN', 'okay what'), false);
  // Rough transcripts of real attempts still count.
  assert.equal(transcriptSupports('HAIRNET', 'hernet inearth'), true);
  assert.equal(transcriptSupports('INEARTH', 'hernet in earth'), true);
  assert.equal(transcriptSupports('ARTIEST', 'artista'), true);
  assert.equal(transcriptSupports('THERIAN', 'the rian'), true);
  // Spelled letters, and no transcript at all, are trusted.
  assert.equal(transcriptSupports('THERIAN', 't h e r i a n'), true);
  assert.equal(transcriptSupports('THERIAN', 'tee aitch ee are eye ay en'), true);
  assert.equal(transcriptSupports('THERIAN', ''), true);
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

test('recap reads every word, then the shorter of missed / got', () => {
  const r = recapText({ reason: 'give_up', allWords: ['EASTING', 'SEATING', 'TEASING'], foundWords: ['SEATING'], remainingWords: ['EASTING', 'TEASING'] });
  assert.equal(r, 'You found one of three. The words are easting, seating, and teasing. You got seating. Say ready when you are.');
});
