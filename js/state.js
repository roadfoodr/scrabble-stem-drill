import { DATA, DEFINITIONS, GIVEAWAY_DEFINITIONS } from './data.js';

export class DrillState {
  constructor() {
    this.queue = [];
    this.idx = 0;
    this.current = null;
    this.random = Math.random;  // tests replace this to pick hint words and order
  }

  buildQueue() {
    const items = [];
    for (const stem of Object.keys(DATA)) {
      for (const letter of Object.keys(DATA[stem]).sort()) {
        items.push({ stem, letter });
      }
    }
    // Fisher-Yates shuffle
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    this.queue = items;
  }

  loadPrompt(index) {
    if (!this.queue.length) this.buildQueue();
    this.idx = ((index % this.queue.length) + this.queue.length) % this.queue.length;
    const { stem, letter } = this.queue[this.idx];
    const words = DATA[stem][letter] || [];
    this.current = {
      stem,
      letter,
      targets: new Set(words),
      found: new Set(),
      hinted: new Set(),
      hintLevel: 0,
      hintPlan: null,
      pendingAdvanceReason: null,
    };
  }

  get promptText() {
    return this.current ? `${this.current.stem} + ${this.current.letter}` : '';
  }

  get remainingCount() {
    return this.current ? this.current.targets.size - this.current.found.size : 0;
  }

  get foundCount() {
    return this.current ? this.current.found.size : 0;
  }

  get allWords() {
    return this.current ? Array.from(this.current.targets).sort() : [];
  }

  get foundWords() {
    return this.current
      ? Array.from(this.current.found).filter(w => !this.current.hinted.has(w)).sort()
      : [];
  }

  get completedWords() {
    return this.current ? Array.from(this.current.found).sort() : [];
  }

  get remainingWords() {
    return this.current
      ? Array.from(this.current.targets).filter(w => !this.current.found.has(w)).sort()
      : [];
  }

  get awaitingAdvance() {
    return !!this.current?.pendingAdvanceReason;
  }

  get allFound() {
    return this.remainingCount <= 0;
  }

  resetHintLevel() {
    if (this.current) {
      this.current.hintLevel = 0;
      this.current.hintPlan = null;
    }
  }

  markFound(word, source = 'user') {
    if (!this.current) return 'invalid';
    const norm = word.toUpperCase().replace(/[^A-Z]/g, '');
    if (!this.current.targets.has(norm)) return 'invalid';
    if (this.current.found.has(norm)) return 'duplicate';
    this.current.found.add(norm);
    if (source === 'hint') {
      this.current.hinted.add(norm);
    }
    // Finding the hinted word ends its hints; finding another word leaves them where they are.
    if (this.current.hintPlan?.word === norm) this.resetHintLevel();
    return 'correct';
  }

  // Hints follow one randomly chosen unfound word until it is found or revealed.
  // Definition and first letters come first in random order, then the pattern, then the
  // word itself; a definition that gives the word away moves to third.
  // Returns { kind: 'letters' | 'definition' | 'pattern' | 'reveal', word, text, displayText }.
  advanceHint() {
    if (!this.current) return null;
    const remaining = this.remainingWords;
    if (remaining.length <= 0) {
      return { kind: 'none', level: 0, text: 'You already have them all.', displayText: 'You already have them all.' };
    }

    let plan = this.current.hintPlan;
    if (!plan || !remaining.includes(plan.word)) {
      plan = this.current.hintPlan = this._newHintPlan(remaining);
    }
    const kind = plan.steps[plan.step];
    plan.step += 1;
    this.current.hintLevel = plan.step;
    const target = plan.word;
    const level = plan.step;

    if (kind === 'letters') {
      const text = `One starts with ${target.slice(0, 2)}.`;
      return { kind, level, text, displayText: text, word: target };
    }
    if (kind === 'definition') {
      const text = DEFINITIONS[target];
      return { kind, level, text, displayText: text, word: target };
    }
    if (kind === 'pattern') {
      const revealIndexes = this._getPatternRevealIndexes(target);
      const spokenPattern = this._renderPattern(target, revealIndexes, 'blank');
      const displayPattern = this._renderPattern(target, revealIndexes, '_');
      return { kind, level, text: spokenPattern, displayText: displayPattern, word: target };
    }
    this.resetHintLevel();
    return { kind: 'reveal', level, text: target, displayText: target, word: target, autoComplete: true };
  }

  _newHintPlan(remaining) {
    const word = remaining[Math.floor(this.random() * remaining.length)];
    let steps;
    if (!DEFINITIONS[word]) steps = ['letters', 'pattern', 'reveal'];
    else if (GIVEAWAY_DEFINITIONS.has(word)) steps = ['letters', 'pattern', 'definition', 'reveal'];
    else steps = [...(this.random() < 0.5 ? ['definition', 'letters'] : ['letters', 'definition']), 'pattern', 'reveal'];
    return { word, steps, step: 0 };
  }

  _getPatternRevealIndexes(target) {
    const letters = target.split('');
    const revealIndexes = new Set();

    if (letters.length === 7) {
      revealIndexes.add(0);
      revealIndexes.add(1);
      const remainingIndexes = [2, 3, 4, 5, 6];
      const additionalRevealCount = Math.random() < 0.5 ? 1 : 2;

      for (let i = remainingIndexes.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [remainingIndexes[i], remainingIndexes[j]] = [remainingIndexes[j], remainingIndexes[i]];
      }

      for (let i = 0; i < additionalRevealCount; i++) {
        revealIndexes.add(remainingIndexes[i]);
      }
    } else if (letters.length >= 5) {
      revealIndexes.add(0);
      revealIndexes.add(1);
      revealIndexes.add(letters.length - 1);
    } else {
      revealIndexes.add(0);
      revealIndexes.add(Math.max(1, letters.length - 1));
    }

    return revealIndexes;
  }

  _renderPattern(target, revealIndexes, hiddenToken = 'blank') {
    const letters = target.split('');
    return letters
      .map((letter, idx) => (revealIndexes.has(idx) ? letter : hiddenToken))
      .join(' ');
  }

  beginChallengeEnd(reason = 'complete') {
    if (!this.current) return null;
    this.current.pendingAdvanceReason = reason || 'complete';
    return this.getRecap();
  }

  clearChallengeEnd() {
    if (this.current) {
      this.current.pendingAdvanceReason = null;
    }
  }

  getRecap(reason = null) {
    if (!this.current) return null;
    const foundWords = this.foundWords;
    return {
      stem: this.current.stem,
      letter: this.current.letter,
      reason: reason || this.current.pendingAdvanceReason || 'complete',
      allWords: this.allWords,
      foundWords,
      remainingWords: this.allWords.filter(w => !foundWords.includes(w)),
    };
  }

  isAdvanceConfirmation(text) {
    const norm = String(text || '')
      .toUpperCase()
      .replace(/[^A-Z ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!norm) return false;
    if (/\b(NOT READY|NOT YET|WAIT|HOLD ON|STOP)\b/.test(norm)) return false;
    return /\b(READY|CONTINUE|NEXT|YES|YEAH|YEP|OK|OKAY|ALRIGHT|SURE|GO|PROCEED|MOVE ON|KEEP GOING|LETS GO|LET S GO|GO AHEAD)\b/.test(norm);
  }

  advanceIfConfirmed(text) {
    if (!this.awaitingAdvance) return false;
    if (text && !this.isAdvanceConfirmation(text)) return false;
    this.next();
    return true;
  }

  next() {
    this.loadPrompt(this.idx + 1);
  }

  // Redo: the same challenge from scratch (found words, hints and recap mode cleared).
  restartCurrent() {
    this.loadPrompt(this.idx);
  }

  skip() {
    this.next();
  }

  serialize() {
    return {
      queue: this.queue,
      idx: this.idx,
      current: this.current ? {
        stem: this.current.stem,
        letter: this.current.letter,
        found: Array.from(this.current.found),
        hinted: Array.from(this.current.hinted),
        hintLevel: this.current.hintLevel,
        hintPlan: this.current.hintPlan,
        pendingAdvanceReason: this.current.pendingAdvanceReason,
      } : null,
    };
  }

  restore(snapshot) {
    this.queue = snapshot.queue;
    this.idx = snapshot.idx;
    if (snapshot.current) {
      const { stem, letter } = snapshot.current;
      const words = DATA[stem][letter] || [];
      this.current = {
        stem,
        letter,
        targets: new Set(words),
        found: new Set(snapshot.current.found),
        hinted: new Set(snapshot.current.hinted || []),
        hintLevel: snapshot.current.hintLevel,
        hintPlan: snapshot.current.hintPlan ? { ...snapshot.current.hintPlan, steps: [...snapshot.current.hintPlan.steps] } : null,
        pendingAdvanceReason: snapshot.current.pendingAdvanceReason || null,
      };
    }
  }

  toPromptContext() {
    const lines = [];
    lines.push('DRILL QUEUE (present in this order):');
    this.queue.forEach((item, i) => {
      const words = DATA[item.stem][item.letter] || [];
      lines.push(`${i + 1}. ${item.stem} + ${item.letter} -> ${words.join(', ')}`);
    });
    lines.push('');
    if (this.current) {
      lines.push('CURRENT STATE:');
      lines.push(`- Currently on item ${this.idx + 1}: ${this.current.stem} + ${this.current.letter}`);
      const found = this.foundWords;
      if (found.length) {
        lines.push(`- Already found: ${found.join(', ')}`);
      }
      if (this.awaitingAdvance) {
        lines.push(`- Challenge ending reason: ${this.current.pendingAdvanceReason}`);
        lines.push('- Waiting for the user to say they are ready for the next challenge.');
      }
      lines.push(`- ${this.remainingCount} of ${this.current.targets.size} remaining`);
      lines.push(`- Hint level: ${this.current.hintLevel}`);
      lines.push('- Resume from this prompt.');
    } else {
      lines.push('CURRENT STATE:');
      lines.push('- Begin with item 1.');
    }
    return lines.join('\n');
  }
}
