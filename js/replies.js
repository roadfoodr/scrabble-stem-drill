// Templated spoken replies. Pure functions, no DOM.
//
// Words are written in lower case for TTS: upper-case obscure words are often read
// as acronyms ("E-N-T-A-S-I-A"). Display text stays upper case elsewhere.
//
// Echo safety: replies should not END with a target word or a command word, because the
// last half-second of playback can leak past the mic gate (Bluetooth delay). Endings
// here are "left", "got that", "set", "you are", etc.

export const say = (word) => word.toLowerCase();

function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function list(words) {
  const w = words.map(say);
  if (w.length <= 1) return w.join('');
  if (w.length === 2) return `${w[0]} and ${w[1]}`;
  return `${w.slice(0, -1).join(', ')}, and ${w[w.length - 1]}`;
}

const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
// Numbers as words: TTS reads them the same, and the echo filter can match them.
export const num = (n) => NUM[n] ?? String(n);

export function leftPhrase(n) {
  if (n <= 0) return "That's all of them.";
  return `${cap(num(n))} left.`;
}

export function prompt(stem, letter) {
  return `${cap(say(stem))} plus ${letter}. Tell me all the bingos.`;
}

export function correct(words, remaining, wrong = []) {
  const no = wrong.length ? ` ${notInSetWords(wrong)}` : '';
  return `${cap(list(words))}.${no} ${leftPhrase(remaining)}`;
}

export function duplicate(words) {
  return `${cap(list(words))}: already got ${words.length === 1 ? 'that one' : 'those'}.`;
}

export function mixed(correctWords, dupWords, remaining) {
  return `${cap(list(correctWords))}. Already had ${list(dupWords)}. ${leftPhrase(remaining)}`;
}

export function notInSet() {
  return 'Not in this set.';
}

// A real anagram of the rack that isn't valid here.
export function notInSetWords(words) {
  return `${cap(list(words))}: not in this set.`;
}

// The recognizer produced a word that can't be an answer (wrong length or letters), so it
// most likely misheard. Say what it heard so the player knows to repeat or spell it.
export function misheard(word) {
  return `I heard ${say(word)}. Say it again or spell it.`;
}

export function didntCatch() {
  return "Sorry, I didn't catch that.";
}

export function hint(h) {
  // h from DrillState.advanceHint(): "One starts with R E.", "One of them means: ...",
  // or a pattern "R blank T ...".
  if (h.kind === 'letters') return `One starts with ${h.word.slice(0, 2).split('').join(' ')}.`;
  if (h.kind === 'definition') return `One of them means: ${speakableDefinition(h.text)}.`;
  return /[.!?]$/.test(h.text) ? h.text : `${h.text}.`;
}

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

export function reveal(word, remaining) {
  return `The word is ${say(word)}: ${word.split('').join(' ')}. ${leftPhrase(remaining)}`;
}

export function allFoundAlready() {
  return 'You already have them all.';
}

// Recap reads every valid word: the drill is for building familiarity.
export function recap({ reason, allWords, foundWords, remainingWords }) {
  const total = allWords.length;
  const parts = [];
  if (reason === 'complete' && remainingWords.length === 0) {
    parts.push(total === 1 ? 'You got it.' : total === 2 ? 'You got both.' : `You got all ${num(total)}.`);
  } else if (reason === 'complete') {
    parts.push('That covers them all.');
  } else {
    parts.push(`You found ${num(foundWords.length)} of ${num(total)}.`);
  }
  parts.push(total === 1 ? `The word is ${say(allWords[0])}.` : `The words are ${list(allWords)}.`);
  // Then the shorter of "what you missed" / "what you got", so nothing is read twice in full.
  if (remainingWords.length && remainingWords.length < total) {
    if (foundWords.length >= remainingWords.length) parts.push(`You missed ${list(remainingWords)}.`);
    else if (foundWords.length) parts.push(`You got ${list(foundWords)}.`);
  }
  parts.push(readyPrompt());
  return parts.join(' ');
}

export function readyPrompt() {
  return 'Say ready when you are.';
}

export function skipping() {
  return 'Skipping.';
}

export function pausingIdle() {
  return "Pausing. Tap resume when you're back.";
}

export function startingOver() {
  return 'Starting over.';
}
