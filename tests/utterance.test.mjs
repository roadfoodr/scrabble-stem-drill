import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, matchGuesses, normalize } from '../js/utterance.js';
import { DATA } from '../js/data.js';

const G = new Set(DATA.TISANE.G);   // EASTING EATINGS GENISTA INGATES INGESTA SEATING TAGINES TEASING
const L = new Set(DATA.TISANE.L);
const none = new Set();
const words = (text, targets = G, found = none) => matchGuesses(normalize(text), targets, found).matches.map((m) => m.word);

test('exact words, several in one breath', () => {
  assert.deepEqual(words('seating and teasing'), ['SEATING', 'TEASING']);
  assert.deepEqual(words('Seating, teasing, tagines.'), ['SEATING', 'TEASING', 'TAGINES']);
});

test('spelled letters, with hyphens and letter names', () => {
  assert.deepEqual(words('s e a t i n g'), ['SEATING']);
  assert.deepEqual(words('S-E-A-T-I-N-G'), ['SEATING']);
  assert.deepEqual(words('t a g i n e ess'), ['TAGINES']);
});

test('split recognitions are joined', () => {
  assert.deepEqual(words('in gates'), ['INGATES']);
  assert.deepEqual(words('nail set', L), ['NAILSET']);
});

test('repeat of a found word is a duplicate, never a different anagram', () => {
  const found = new Set(['SEATING']);
  const m = matchGuesses(normalize('seating'), G, found).matches;
  assert.deepEqual(m.map((x) => [x.word, x.status]), [['SEATING', 'duplicate']]);
});

test('fuzzy needs a unique best match', () => {
  assert.deepEqual(words('tagins'), ['TAGINES']);          // distance 1, unique
  assert.deepEqual(words('eatines'), ['EATINGS']);         // bench: Nova-3 heard EATINGS as "eatines"
  assert.deepEqual(words('sitting'), []);                  // not close to one target only
});

test('a word one edit from two anagrams is not credited', () => {
  // EASTING vs EATINGS: "EATINS" is distance 1 from EATINGS and 2 from EASTING... check a true tie:
  const T = new Set(['RETAINS', 'RETINAS']);
  assert.deepEqual(words('retains', T), ['RETAINS']);
  assert.deepEqual(words('retanis', T), []);               // distance 2 from both -> ambiguous
});

test('classify routes commands, questions, misses and noise', () => {
  const ctx = { targets: G, found: none };
  assert.equal(classify('hint', ctx).command, 'hint');
  assert.equal(classify('give me a hint', ctx).command, 'hint');
  assert.equal(classify('skip', ctx).command, 'skip');
  assert.equal(classify('I give up', ctx).command, 'giveUp');
  assert.equal(classify('what does tagines mean', ctx).type, 'chat');
  assert.equal(classify('is genista a plant', ctx).type, 'chat');
  assert.equal(classify('routines', ctx).type, 'miss');
  assert.equal(classify('um okay', ctx).type, 'noise');
  assert.equal(classify('p a t i', ctx).type, 'noise');     // partial spelling is not a chat turn
  assert.equal(classify('seating', ctx).type, 'guesses');
});

test('redo and pause commands', () => {
  const ctx = { targets: G, found: none };
  for (const t of ['redo', 'Re-do.', 'do over', "let's do it over", 'start over', 'can we start over', 'restart', 'reset']) {
    assert.equal(classify(t, ctx).command, 'redo', t);
  }
  for (const t of ['stop', 'Pause.', 'paws', 'quit', 'please stop', 'I quit']) assert.equal(classify(t, ctx).command, 'pause', t);
  for (const t of ['pastor', 'quite', 'redone']) assert.notEqual(classify(t, ctx).type, 'command', t);
});

test('hint synonyms that recognize more reliably than a lone "hint"', () => {
  const ctx = { targets: G, found: none };
  for (const t of ['clue', 'help', 'give me a clue', 'hints please']) assert.equal(classify(t, ctx).command, 'hint', t);
  for (const t of ['end', 'and', 'head', 'int']) assert.equal(classify(t, ctx).command, 'hint', t);   // user's real mishearings of a lone "hint"
});

test('a rack anagram that is not a target is never fuzzily credited', () => {
  const D = new Set(DATA.SATIRE.D);               // has STAIDER, not STAIRED
  assert.deepEqual(words('staired', D), []);
  const c = classify('staired', { targets: D, found: none });
  assert.equal(c.type, 'miss');
  assert.deepEqual(c.anagrams, ['STAIRED']);
  assert.deepEqual(words('staider', D), ['STAIDER']);
  assert.deepEqual(words('s t a i r e d', D), []); // spelled phony, same rule
  const m = classify('staid', { targets: D, found: none });
  assert.equal(m.type, 'miss');
  assert.deepEqual(m.anagrams, [], 'a 5-letter word is a mishearing, not a wrong anagram');
});

test('a lone near-miss of a short command counts as that command', () => {
  const ctx = { targets: G, found: none };
  for (const t of ['int', 'hin', 'hints', 'Hint.']) assert.equal(classify(t, ctx).command, 'hint', t);
  for (const t of ['skit', 'kip']) assert.equal(classify(t, ctx).command, 'skip', t);
  for (const t of ['it', 'okay', 'um']) assert.equal(classify(t, ctx).type === 'command', false, t);
  assert.equal(classify('seating and teasing', ctx).type, 'guesses', '"and" inside a list is still just a separator');
  assert.notEqual(classify('the end', ctx).command, 'hint', 'only when said alone');
  assert.equal(classify('int teasing', ctx).type, 'guesses', 'only when the word stands alone');
});

test('spelled words: letters, hyphens, dots, letter names, one letter dropped, wrong order', () => {
  const D = new Set(DATA.SATIRE.D);
  for (const t of ['s t a i d e r', 'S-T-A-I-D-E-R', 'S. T. A. I. D. E. R.', 'ess tee a i dee e are', 'ess tee ay eye dee ee are']) {
    assert.deepEqual(words(t, D), ['STAIDER'], t);
  }
  assert.deepEqual(words('s t a i d r', D), ['STAIDER'], 'one letter missed: unique fuzzy');
  assert.deepEqual(classify('s t a i r e d', { targets: D, found: none }).anagrams, ['STAIRED']);
});
