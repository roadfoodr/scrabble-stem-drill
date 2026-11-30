// Code-side checks on what Gemini reports, and the spoken text the app hands back to it.
// Pure functions, no DOM, so Node tests can drive them.

export const normWord = (w) => String(w || '').toUpperCase().replace(/[^A-Z]/g, '');

const sortLetters = (w) => w.split('').sort().join('');

// True if `word` uses exactly the challenge's tiles (every target is an anagram of the rack).
export function isRackAnagram(word, targets) {
  const first = targets[Symbol.iterator]().next().value;
  return !!first && word.length === first.length && sortLetters(word) === sortLetters(first);
}

// Gemini proposes `word` (a target) and says it literally heard `heard`.
// Returns { word, rejected }:
//   - heard is itself a target: credit that one (Gemini picked a neighbour by mistake).
//   - heard is an anagram of the rack that isn't a target (STAIRED when the set has
//     STAIDER): a deliberate wrong answer, never a mishearing, so reject it.
//   - otherwise trust Gemini's match; recognizing obscure words is its strength.
export function checkGuess(word, heard, targets) {
  const w = normWord(word);
  const h = normWord(heard);
  const set = targets instanceof Set ? targets : new Set(targets);
  if (h && h !== w) {
    if (set.has(h)) return { word: h, rejected: false };
    if (isRackAnagram(h, set)) return { word: h, rejected: true };
  }
  return { word: w, rejected: false };
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Gemini sometimes turns one spoken word into two targets: "artiest" (transcribed "artista")
// came back as both ARTIEST and ARTISTE, and both were credited. When a batch of guesses
// would credit more new targets than the user said words, keep the ones closest to the
// transcript (ties go to Gemini's order) and drop the rest. Some noise is accepted: the
// closest spelling isn't always the word said ("artista" is nearer ARTISTE).
// guesses: [{ word, heard }] from mark_word_found calls in one batch.
// Returns the targets to drop, or [] when the batch is fine (or the transcript is missing
// or only spelled letters, so the words can't be counted).
export function overCredited(guesses, transcript, targets, found = []) {
  const said = String(transcript || '').toUpperCase().split(/[^A-Z]+/).filter((w) => w.length >= 4);
  if (!said.length) return [];
  const set = targets instanceof Set ? targets : new Set(targets);
  const done = new Set(found);
  const fresh = new Set();
  for (const g of guesses) {
    const c = checkGuess(g.word, g.heard, set);
    if (!c.rejected && set.has(c.word) && !done.has(c.word)) fresh.add(c.word);
  }
  if (fresh.size <= said.length) return [];
  const distance = (w) => Math.min(...said.map((s) => editDistance(w, s)));
  // Array sort is stable, so equal distances keep Gemini's order.
  const ranked = [...fresh].sort((a, b) => distance(a) - distance(b));
  return ranked.slice(said.length);
}

// Does the transcript contain anything that could be `word`? Gemini once credited THERIAN
// when the user said "hint" (transcribed "and"): it re-sent a word the app had declined a
// moment earlier. Transcripts of obscure words are rough ("hernet" for HAIRNET, "in earth"
// for INEARTH, "artista" for ARTIEST), so the bar is low: some word, two or three adjacent
// words joined, or a run of spelled letters, of 4+ letters and within about half the word's
// length in edits. Four or more tokens, mostly one to three letters ("tee aitch ee ..."),
// look like spelling and are trusted, since letter names transcribe badly.
export function transcriptSupports(word, transcript) {
  const w = normWord(word);
  const toks = String(transcript || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
  if (!toks.length) return true;   // nothing to check against
  if (toks.length >= 4 && toks.filter((t) => t.length <= 3).length >= toks.length * 0.75) return true;
  const frags = [];
  toks.forEach((t, i) => {
    frags.push(t);
    if (i + 1 < toks.length) frags.push(t + toks[i + 1]);
    if (i + 2 < toks.length) frags.push(t + toks[i + 1] + toks[i + 2]);
  });
  let run = '';
  for (const t of [...toks, '--']) {
    if (t.length === 1) run += t;
    else { if (run) frags.push(run); run = ''; }
  }
  const max = Math.ceil(w.length / 2);
  return frags.some((f) => f.length >= 4 && editDistance(f, w) <= max);
}

// A lone "hint" loses or blurs its h: v3's testing heard "end", "int", "head" and "and".
// Said alone, none of these is a guess.
const HINT_SOUNDALIKES = new Set(['HINT', 'HINTS', 'END', 'AND', 'HEAD', 'INT', 'HEN', 'HAND', 'HIND', 'HENT', 'INN', 'CLUE']);

export function soundsLikeHint(transcript) {
  const toks = String(transcript || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
  return toks.length === 1 && HINT_SOUNDALIKES.has(toks[0]);
}

// Words that mean "end (or skip) this challenge". Gemini once ended a challenge when the
// user said "inertia", so the app checks the user's own words before ending one.
const ENDING = /\b(GIVE UP|GIVING UP|I GIVE|FINISH|FINISHED|DONE|MOVE ON|NEXT|SKIP|END|ENOUGH|THATS ALL|THAT IS ALL|STOP|QUIT|PASS|NO MORE|IM OUT)\b/;

export function soundsLikeEnding(text) {
  const n = String(text || '').toUpperCase().replace(/['’]/g, '').replace(/[^A-Z]+/g, ' ').trim();
  // A lone "end" is far more often "hint" with its h lost.
  if (soundsLikeHint(n)) return false;
  return ENDING.test(n);
}

// --- Spoken text. Words in lower case: upper-case obscure words get read as acronyms. ---

export const say = (w) => String(w).toLowerCase();
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
export const num = (n) => NUM[n] ?? String(n);
export const letters = (w) => String(w).toUpperCase().split('').join(' ');

export function list(words) {
  const w = words.map(say);
  if (w.length <= 1) return w.join('');
  if (w.length === 2) return `${w[0]} and ${w[1]}`;
  return `${w.slice(0, -1).join(', ')}, and ${w[w.length - 1]}`;
}
export function leftPhrase(n) {
  return n <= 0 ? "That's all of them." : `${cap(num(n))} left.`;
}

export const spoken = {
  correct: (word, remaining) => `${cap(say(word))}. ${leftPhrase(remaining)}`,
  duplicate: (word) => `${cap(say(word))}: already got that one.`,
  notInSet: (word) => (word ? `${cap(say(word))}: not in this set.` : 'Not in this set.'),
  misheard: (heard) => `I heard ${say(heard)}. Say it again or spell it.`,
  hintStart: (word) => `One starts with ${letters(word.slice(0, 2))}.`,
  reveal: (word) => `The word is ${say(word)}: ${letters(word)}.`,
  waitingForReady: () => 'Say ready when you want the next challenge.',
};

// One reply for several guesses in one breath:
//   "Terrain and trainer. One left."  /  "Terrain and trainer. You got all three. The words are ..."
// items: [{ kind: 'correct' | 'duplicate' | 'notInSet' | 'misheard', word }]
// remaining: targets still to find; recap: recap text if the batch finished the challenge.
export function batchText(items, remaining, recap = '') {
  const of = (kind) => items.filter((i) => i.kind === kind);
  const correct = of('correct').map((i) => i.word);
  const dup = of('duplicate').map((i) => i.word);
  const notInWords = of('notInSet').map((i) => i.word).filter(Boolean);
  const notInBare = of('notInSet').some((i) => !i.word);
  const misheard = of('misheard').map((i) => i.word);
  const parts = [];
  if (correct.length) parts.push(`${cap(list(correct))}.`);
  if (dup.length) {
    parts.push(correct.length
      ? `Already had ${list(dup)}.`
      : `${cap(list(dup))}: already got ${dup.length === 1 ? 'that one' : 'those'}.`);
  }
  if (notInWords.length) parts.push(`${cap(list(notInWords))}: not in this set.`);
  else if (notInBare && !parts.length) parts.push('Not in this set.');
  if (misheard.length) {
    const it = misheard.length === 1 ? 'it' : 'them';
    parts.push(`I heard ${list(misheard)}. Say ${it} again or spell ${it}.`);
  }
  if (recap) parts.push(recap);
  else if (correct.length) parts.push(leftPhrase(remaining));
  return parts.join(' ');
}

// Recap reads every valid word (the drill builds familiarity), then the shorter of
// "you missed" / "you got", then asks for ready.
export function recapText({ reason, allWords, foundWords, remainingWords }) {
  const total = allWords.length;
  const parts = [];
  if (reason === 'complete' && remainingWords.length === 0) {
    parts.push(total === 1 ? 'You got it.' : total === 2 ? 'You got both.' : `You got all ${num(total)}.`);
  } else {
    parts.push(`You found ${num(foundWords.length)} of ${num(total)}.`);
  }
  parts.push(total === 1 ? `The word is ${say(allWords[0])}.` : `The words are ${list(allWords)}.`);
  if (remainingWords.length && remainingWords.length < total) {
    if (foundWords.length >= remainingWords.length) parts.push(`You missed ${list(remainingWords)}.`);
    else if (foundWords.length) parts.push(`You got ${list(foundWords)}.`);
  }
  parts.push('Say ready when you are.');
  return parts.join(' ');
}
