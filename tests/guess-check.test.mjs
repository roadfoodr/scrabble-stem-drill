import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkGuess, recapText, spoken } from '../js/guess-check.js';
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

test('recap reads every word, then the shorter of missed / got', () => {
  const r = recapText({ reason: 'give_up', allWords: ['EASTING', 'SEATING', 'TEASING'], foundWords: ['SEATING'], remainingWords: ['EASTING', 'TEASING'] });
  assert.equal(r, 'You found one of three. The words are easting, seating, and teasing. You got seating. Say ready when you are.');
});
