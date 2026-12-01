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

// The one transcript check on credits. Gemini hears the audio; its input transcript is a
// second, rougher opinion ("hernet" for HAIRNET, "artista" for ARTIEST, and "2616" for
// "antisex sextain"). So the transcript may only block a credit when it clearly
// contradicts it:
//   - it has real words (4+ letters, not spelled-out letters), and
//   - nothing in it resembles the credited word, once each spoken word backs at most
//     one credit (one "artista" can't back both ARTIEST and ARTISTE).
// A transcript that is empty, digits, short scraps or spelling contradicts nothing.
// guesses: [{ word, heard }] from the mark_word_found calls in one batch. Words already
// found are left out: they cost nothing, and mustn't take a spoken word from a new one.
// Returns the new credits the transcript contradicts.
export function unbackedCredits(guesses, transcript, targets, found = []) {
  const toks = String(transcript || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
  const spelled = toks.length >= 4 && toks.filter((t) => t.length <= 3).length >= toks.length * 0.75;
  if (spelled || !toks.some((t) => t.length >= 4)) return [];

  const set = targets instanceof Set ? targets : new Set(targets);
  const done = new Set(found);
  const credits = [...new Set(guesses.map((g) => checkGuess(g.word, g.heard, set)).filter((c) => !c.rejected).map((c) => c.word))]
    .filter((w) => !done.has(w));

  // What the transcript offers: each word, two or three adjacent words joined ("in earth"),
  // and runs of single letters.
  const frags = [];
  for (let i = 0; i < toks.length; i++) {
    for (let n = 1; n <= 3 && i + n <= toks.length; n++) frags.push({ text: toks.slice(i, i + n).join(''), from: i, to: i + n });
  }
  for (let i = 0; i < toks.length;) {
    let j = i;
    while (j < toks.length && toks[j].length === 1) j++;
    if (j - i >= 2) frags.push({ text: toks.slice(i, j).join(''), from: i, to: j });
    i = Math.max(j, i + 1);
  }

  // Closest pairs first (ties keep Gemini's order); each spoken word backs one credit.
  const pairs = [];
  credits.forEach((w, k) => {
    for (const f of frags) {
      if (f.text.length < 4) continue;
      const d = editDistance(f.text, w);
      if (d <= Math.ceil(w.length / 2)) pairs.push({ k, f, d });
    }
  });
  pairs.sort((a, b) => a.d - b.d || a.k - b.k);
  const used = new Set();
  const backed = new Set();
  for (const { k, f } of pairs) {
    if (backed.has(k)) continue;
    let free = true;
    for (let t = f.from; t < f.to; t++) if (used.has(t)) free = false;
    if (!free) continue;
    backed.add(k);
    for (let t = f.from; t < f.to; t++) used.add(t);
  }
  return credits.filter((_, k) => !backed.has(k));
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
// "Stop" and "quit" pause the drill instead (see PAUSE).
const ENDING = /\b(GIVE UP|GIVING UP|I GIVE|FINISH|FINISHED|DONE|MOVE ON|NEXT|SKIP|END|ENOUGH|THATS ALL|THAT IS ALL|PASS|NO MORE|IM OUT)\b/;
// Start the current challenge over, clearing its found words and hints.
const REDO = /\b(REDO|RE DO|DO OVER|DO IT OVER|DO THIS OVER|DO THAT OVER|START OVER|START AGAIN|RESTART|RESET)\b/;
// Pause the drill, as the Pause button does ("paws" is how a transcript may spell it).
const PAUSE = /\b(PAUSE|PAUSED|PAWS|STOP|QUIT)\b/;

const commandText = (text) => String(text || '').toUpperCase().replace(/['’]/g, '').replace(/[^A-Z]+/g, ' ').trim();

export function soundsLikeEnding(text) {
  const n = commandText(text);
  // A lone "end" is far more often "hint" with its h lost.
  if (soundsLikeHint(n)) return false;
  return ENDING.test(n);
}

export const soundsLikeRedo = (text) => REDO.test(commandText(text));
export const soundsLikePause = (text) => PAUSE.test(commandText(text));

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
  definition: (def) => `One of them means: ${speakableDefinition(def)}.`,
  reveal: (word) => `The word is ${say(word)}: ${letters(word)}.`,
  waitingForReady: () => 'Say ready when you want the next challenge.',
  pausing: () => "Pausing. Tap resume when you're back.",
};

// A definition read aloud: "aigrette (a tuft of feathers)" -> "aigrette, a tuft of feathers";
// a leading dash ("— used to toast one's health") is dropped.
export function speakableDefinition(def) {
  return String(def || '')
    .replace(/^\s*[—–-]\s*/, '')
    .replace(/\s*\(\s*/g, ', ')
    .replace(/\s*\)\s*/g, ' ')
    .replace(/\s+([;,])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;,]$/, '');
}

// What to say for a hint from DrillState.advanceHint() (not the reveal).
export function hintText(hint) {
  if (hint.kind === 'letters') return spoken.hintStart(hint.word);   // spaced so "RE" isn't read as a word
  if (hint.kind === 'definition') return spoken.definition(hint.text);
  return /[.!?]$/.test(hint.text) ? hint.text : `${hint.text}.`;
}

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
