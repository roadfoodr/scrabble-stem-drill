// Pure transcript parsing: commands, guesses, and routing. No DOM, no window,
// so Node tests can drive it directly.
import { levenshtein } from './fuzzy-match.js';

// Upper-case letters and single spaces. Hyphens and commas split ("s-e-a-t" -> "S E A T"),
// apostrophes join ("let's" -> "LETS").
export function normalize(text) {
  return String(text || '')
    .toUpperCase()
    .replace(/['’]/g, '')
    .replace(/[^A-Z]+/g, ' ')
    .trim();
}

export function tokenize(norm) {
  return norm ? norm.split(' ') : [];
}

// Letter names a recognizer may write when someone spells a word aloud.
// Only used inside a run of spelled letters, never on their own.
const LETTER_NAMES = {
  AY: 'A', BEE: 'B', SEE: 'C', SEA: 'C', DEE: 'D', EE: 'E', EF: 'F', EFF: 'F', GEE: 'G',
  AITCH: 'H', EYE: 'I', JAY: 'J', KAY: 'K', EL: 'L', ELL: 'L', EM: 'M', EN: 'N', OH: 'O',
  PEE: 'P', CUE: 'Q', QUEUE: 'Q', AR: 'R', ARE: 'R', ES: 'S', ESS: 'S', TEE: 'T', TEA: 'T',
  YOU: 'U', VEE: 'V', EX: 'X', WHY: 'Y', ZEE: 'Z', ZED: 'Z',
};

const COMMAND_PATTERNS = {
  hint: /\b(HINT|HINTS|CLUE|HELP)\b/,
  skip: /\bSKIP\b/,
  repeat: /\b(REPEAT|SAY (THAT|IT) AGAIN|WHAT WAS THE (STEM|PROMPT|CHALLENGE))\b/,
  giveUp: /\b(I GIVE UP|GIVE UP|FINISH|FINISHED|DONE|MOVE ON|END CHALLENGE|END THIS CHALLENGE|THATS ALL|THAT IS ALL)\b/,
  // Start this challenge over: found words and hints cleared.
  redo: /\b(REDO|RE DO|DO OVER|DO IT OVER|DO THIS OVER|DO THAT OVER|START OVER|START AGAIN|RESTART|RESET)\b/,
  // Pause, as the Pause button does ("paws" is how a recognizer may spell it).
  pause: /\b(PAUSE|PAUSED|PAWS|STOP|QUIT)\b/,
};

// What a lone "hint" has come back as (user's real-voice tests, plus close variants).
const HINT_SOUNDALIKES = new Set(['END', 'AND', 'HEAD', 'INT', 'HEN', 'HAND', 'HIND', 'HENT', 'INN']);

const NOT_READY =/\b(NOT READY|NOT YET|WAIT|HOLD ON|STOP)\b/;
const READY = /\b(READY|CONTINUE|NEXT|YES|YEAH|YEP|OK|OKAY|ALRIGHT|SURE|GO|PROCEED|MOVE ON|KEEP GOING|LETS GO|GO AHEAD)\b/;

export function isAdvanceConfirmation(norm) {
  if (!norm || NOT_READY.test(norm)) return false;
  return READY.test(norm);
}

// Returns 'hint' | 'skip' | 'repeat' | 'giveUp' | 'redo' | 'pause' | null. Only short utterances or ones
// that start with the command count, so "should I skip this one?" style questions
// still route to chat when long.
export function detectCommand(norm) {
  const toks = tokenize(norm);
  if (!toks.length) return null;
  for (const [cmd, re] of Object.entries(COMMAND_PATTERNS)) {
    if (re.test(norm) && toks.length <= 6) return cmd;
  }
  // A lone "hint" loses or blurs its h: the user's tests heard "end", "int", "head" and
  // "and". Said alone, none of these means anything else in the drill.
  if (toks.length === 1 && HINT_SOUNDALIKES.has(toks[0])) return 'hint';
  // A lone short word one edit from a command is that command ("skip" heard as "skit").
  if (toks.length === 1 && toks[0].length >= 3 && toks[0].length <= 5) {
    for (const [word, cmd] of [['HINT', 'hint'], ['CLUE', 'hint'], ['SKIP', 'skip']]) {
      if (levenshtein(toks[0], word) <= 1) return cmd;
    }
  }
  return null;
}

const QUESTION_START = /^(WHAT|WHATS|WHY|HOW|WHO|WHEN|WHERE|WHICH|IS|ISNT|ARE|DOES|DO|DID|CAN|COULD|WOULD|SHOULD|TELL|EXPLAIN|DEFINE|GIVE ME|HOW MANY)\b/;

export function looksLikeQuestion(norm) {
  return QUESTION_START.test(norm);
}

// Words that are never guesses even if they are long enough to look like one.
const COMMON = new Set(`ABOUT AFTER AGAIN ALRIGHT ALSO ANOTHER ANSWER BECAUSE BEFORE BINGO BINGOS BLANK COULD
DOES DOESNT EXPLAIN GUESS HELLO LETTER LETTERS MAYBE MEANING MEANS NEVER OKAY OTHER OTHERS PLEASE
REALLY RIGHT SORRY START STARTS STILL THANK THANKS THEIR THERE THESE THING THINK THOSE THREE WAIT
WHERE WHICH WHILE WORDS WOULD WRONG ACTUALLY ANYTHING SOMETHING SECOND REMAINING LEFT`.split(/\s+/));

// True if the whole utterance is spelled letters ("s t a i", "ess tee"), with at least 2.
export function isLetterRun(text) {
  const toks = tokenize(normalize(text));
  if (toks.length < 2) return false;
  return expandLetterRun(toks, 0).next === toks.length;
}

function expandLetterRun(tokens, i) {
  // A run of single letters, allowing letter names ("ESS", "TEE") once the run has started
  // or when the next token is a letter or another letter name ("ess tee ay eye ...").
  const letters = [];
  let j = i;
  const letterish = (t) => !!t && (t.length === 1 || !!LETTER_NAMES[t]);
  while (j < tokens.length) {
    const t = tokens[j];
    if (t.length === 1) { letters.push(t); j++; continue; }
    const name = LETTER_NAMES[t];
    if (name && (letters.length > 0 || letterish(tokens[j + 1]))) { letters.push(name); j++; continue; }
    break;
  }
  return { word: letters.join(''), next: j };
}

// Unique-best fuzzy match. Targets within a challenge are anagrams, often within
// edit distance 2 of each other, so a match must beat every other target.
function fuzzyMatch(fragment, targets) {
  if (fragment.length < 5) return null;
  let best = null, bestD = Infinity, secondD = Infinity;
  for (const w of targets) {
    const d = levenshtein(fragment, w);
    if (d < bestD) { secondD = bestD; bestD = d; best = w; }
    else if (d < secondD) secondD = d;
  }
  const maxD = fragment.length >= 6 ? 2 : 1;
  if (bestD > maxD) return null;
  if (secondD - bestD < 1) return null;           // tie: ambiguous anagram
  if (bestD === 2 && secondD - bestD < 2) return null; // distance 2 needs a clear margin
  return best;
}

const sortLetters = (w) => w.split('').sort().join('');

// True if `word` uses exactly the challenge's seven tiles (the letters every target shares).
export function isRackAnagram(word, targets) {
  const first = targets[Symbol.iterator]().next().value;
  return !!first && word.length === first.length && sortLetters(word) === sortLetters(first);
}

// Parse a transcript into guesses against the current challenge.
//   targets: iterable of upper-case target words (all of them, found or not)
//   found:   Set of words already found
// Returns { matches: [{ word, heard, status: 'correct'|'duplicate', how }], unmatched: [string] }
//
// An anagram of the rack that isn't a target (STAIRED in SATIRE+D, a phony, a word from
// another lexicon) is a deliberate wrong answer, never a mishearing: it must not be fuzzily
// credited as a neighbouring target (STAIRED -> STAIDER is only two edits).
export function matchGuesses(norm, targets, found) {
  const targetList = Array.from(targets);
  const targetSet = new Set(targetList);
  const fuzzy = (frag) => (isRackAnagram(frag, targetList) ? null : fuzzyMatch(frag, targetList));
  const toks = tokenize(norm);
  const matches = [];
  const unmatched = [];
  const seen = new Set();

  const record = (word, heard, how) => {
    if (seen.has(word)) return;
    seen.add(word);
    matches.push({ word, heard, how, status: found.has(word) ? 'duplicate' : 'correct' });
  };

  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    if (t === 'AND' || t === 'PLUS' || t === 'THEN' || t === 'ALSO') { i++; continue; }

    // Exact match on 2-3 joined tokens ("in gates" -> INGATES).
    let joined = false;
    for (const w of [3, 2]) {
      if (i + w > toks.length) continue;
      const cand = toks.slice(i, i + w).join('');
      if (targetSet.has(cand)) { record(cand, toks.slice(i, i + w).join(' '), 'joined'); i += w; joined = true; break; }
    }
    if (joined) continue;

    // Spelled letters ("S E A T I N G").
    const run = expandLetterRun(toks, i);
    if (run.word.length >= 2) {
      i = run.next;
      if (targetSet.has(run.word)) { record(run.word, run.word, 'spelled'); continue; }
      const f = run.word.length >= 6 ? fuzzy(run.word) : null;
      if (f) { record(f, run.word, 'spelled-fuzzy'); continue; }
      if (run.word.length >= 5) unmatched.push(run.word);
      continue;
    }

    if (targetSet.has(t)) { record(t, t, 'exact'); i++; continue; }
    if (COMMON.has(t)) { i++; continue; }

    const f1 = fuzzy(t);
    if (f1) { record(f1, t, 'fuzzy'); i++; continue; }

    // Fuzzy on two joined tokens ("in gate" -> INGATES, "a nestry" -> ANESTRI), unless the
    // next token is a target on its own ("stain in stainer").
    if (i + 1 < toks.length && !targetSet.has(toks[i + 1])) {
      const pair = t + toks[i + 1];
      if (pair.length >= 6 && pair.length <= 9) {
        const f2 = fuzzy(pair);
        if (f2) { record(f2, `${t} ${toks[i + 1]}`, 'fuzzy-joined'); i += 2; continue; }
      }
    }

    if (t.length >= 5) unmatched.push(t);
    i++;
  }
  return { matches, unmatched };
}

// Decide what an utterance is. Returns one of:
//   { type: 'empty' }
//   { type: 'command', command }
//   { type: 'guesses', matches, unmatched }
//   { type: 'miss', unmatched }        short utterance with a word-like token that isn't in the set
//   { type: 'chat' }                   a question or remark for the side channel
//   { type: 'noise' }                  nothing actionable ("um", "okay")
export function classify(text, { targets, found }) {
  const norm = normalize(text);
  const toks = tokenize(norm);
  if (!toks.length) return { type: 'empty', norm };

  const command = detectCommand(norm);
  const question = looksLikeQuestion(norm);
  if (command && !(question && toks.length > 4 && command !== 'hint')) return { type: 'command', command, norm };

  const { matches, unmatched } = matchGuesses(norm, targets, found);
  if (matches.length && !(question && toks.length > 3)) return { type: 'guesses', matches, unmatched, norm };

  // Spelled letters don't make an utterance conversational: count word tokens only.
  const wordToks = toks.filter((t) => t.length >= 2 && !LETTER_NAMES[t]).length;
  if (question || wordToks >= 4) return { type: 'chat', norm };
  // A miss is either a rack anagram that isn't in the set (a real wrong answer) or, more
  // often, something the recognizer turned into a different word (wrong length or letters).
  if (unmatched.length) return { type: 'miss', unmatched, anagrams: unmatched.filter((w) => isRackAnagram(w, targets)), norm };
  return { type: 'noise', norm };
}
