import { DrillState } from './state.js';
import { DEFINITIONS } from './data.js';
import { GeminiDrill } from './gemini-drill.js';
import { OfflineFallback } from './offline-fallback.js';
import { unlockAudio } from './audio-context.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);

// Tuning overrides: ?tail=ms (mic mute after Gemini stops), ?vad=ms (silence that ends
// the user's turn), ?eos=low|high (end-of-speech sensitivity), ?nointerrupt=1 (Gemini
// ignores speech that starts while it is still generating), ?idle=seconds (quiet time
// before pausing; default 240, 0 turns it off).
const num = (k) => (query.get(k) && Number.isFinite(+query.get(k)) ? +query.get(k) : undefined);
const DRILL_OPTIONS = {
  tailMs: num('tail'),
  idleMs: num('idle') === undefined ? undefined : num('idle') * 1000,
  silenceMs: num('vad'),
  endSensitivity: query.get('eos') || undefined,
  noInterruption: query.get('nointerrupt') === '1',
};

// --- State ---
let drillState = null;
let geminiDrill = null;
let offline = null;
let snapshot = null;
let mode = 'idle'; // 'idle' | 'gemini' | 'offline' | 'paused'

// --- Worker URL ---
const WORKER_URL =
  query.get('ws') ||
  `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;

// --- UI helpers ---
function setMode(m) {
  mode = m;
  updateUI();
}

function updateUI() {
  const btnPrimary = $('btnPrimary');
  const btnHint = $('btnHint');
  const btnSkip = $('btnSkip');
  const recapPending = !!drillState?.awaitingAdvance;

  switch (mode) {
    case 'idle':
      btnPrimary.textContent = 'Start';
      btnPrimary.className = 'good';
      btnHint.disabled = true;
      btnSkip.disabled = true;
      $('connPill').textContent = 'Mode: --';
      $('connPill').className = 'pill';
      $('prompt').textContent = 'Tap Start';
      showStatus('');
      clearHeardGuess();
      $('progressPill').textContent = '--';
      renderFoundWords();
      break;
    case 'gemini':
      btnPrimary.textContent = 'Pause';
      btnPrimary.className = 'danger';
      btnHint.disabled = recapPending;
      btnSkip.disabled = recapPending;
      $('connPill').textContent = 'Mode: Gemini';
      $('connPill').className = 'pill conn-gemini';
      break;
    case 'offline':
      btnPrimary.textContent = 'Pause';
      btnPrimary.className = 'danger';
      btnHint.disabled = recapPending;
      btnSkip.disabled = recapPending;
      $('connPill').textContent = 'Mode: Offline';
      $('connPill').className = 'pill conn-offline';
      break;
    case 'paused':
      btnPrimary.textContent = 'Resume';
      btnPrimary.className = 'good';
      btnHint.disabled = true;
      btnSkip.disabled = true;
      $('connPill').textContent = 'Mode: Paused';
      $('connPill').className = 'pill';
      break;
  }
}

function showStatus(text = '') {
  $('status').textContent = text;
}

function showHeardGuess(text = '') {
  const heardGuess = $('heardGuess');
  heardGuess.textContent = text ? `Heard: ${text}` : '';
  heardGuess.hidden = !text;
}

function clearHeardGuess() {
  showHeardGuess('');
}

function renderWordList(container, words, emptyText, itemClass = '') {
  container.textContent = '';

  if (!words.length) {
    const empty = document.createElement('div');
    empty.className = 'found-empty';
    empty.textContent = emptyText;
    container.appendChild(empty);
    return;
  }

  // Recap lists: each word with its definition underneath, as Tinware shows them.
  for (const word of words) {
    const item = document.createElement('div');
    item.className = itemClass ? `found-word ${itemClass}` : 'found-word';
    item.textContent = word;
    if (DEFINITIONS[word]) {
      const def = document.createElement('div');
      def.className = 'word-definition';
      def.textContent = DEFINITIONS[word];
      item.appendChild(def);
    }
    container.appendChild(item);
  }
}

function renderFoundWords() {
  const container = $('foundWords');
  const words = drillState?.current ? drillState.completedWords : [];

  // Clear and show empty state when there are no words
  if (!words.length) {
    container.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'found-empty';
    empty.textContent = 'No correct words yet.';
    container.appendChild(empty);
    return;
  }

  // Remove empty-state placeholder if present
  const emptyEl = container.querySelector('.found-empty');
  if (emptyEl) container.removeChild(emptyEl);

  // Build a set of words already rendered
  const rendered = new Set(
    [...container.querySelectorAll('.found-word')].map(el => el.textContent)
  );

  // Append only new words, with entrance animation
  for (const word of words) {
    if (!rendered.has(word)) {
      const item = document.createElement('div');
      item.className = 'found-word found-word-new';
      item.textContent = word;
      container.appendChild(item);
      // Remove animation class after it completes so styles settle cleanly
      item.addEventListener('animationend', () => item.classList.remove('found-word-new'), { once: true });
    }
  }

  // If the full list was reset (e.g. new round started), re-render from scratch
  const renderedCount = container.querySelectorAll('.found-word').length;
  if (renderedCount > words.length) {
    container.innerHTML = '';
    for (const word of words) {
      const item = document.createElement('div');
      item.className = 'found-word';
      item.textContent = word;
      container.appendChild(item);
    }
  }
}

function renderRecap() {
  const recapPanel = $('recapPanel');
  const foundWordsPanel = $('foundWordsPanel');
  if (!drillState?.awaitingAdvance) {
    recapPanel.hidden = true;
    foundWordsPanel.hidden = false;
    return;
  }

  const recap = drillState.getRecap();
  recapPanel.hidden = false;
  foundWordsPanel.hidden = true;
  renderWordList(
    $('recapFoundWords'),
    recap?.foundWords || [],
    'No correct words found.',
    'found-word-good'
  );
  renderWordList(
    $('recapMissedWords'),
    recap?.remainingWords || [],
    'No missed words.',
    'found-word-missed'
  );
}

function refreshDrillUi() {
  updateUI();
  showProgress();
  renderFoundWords();
  renderRecap();
}

function applyGeminiUiUpdate(update) {
  if (!update) {
    refreshDrillUi();
    return;
  }

  if (update.clearHeard) {
    clearHeardGuess();
  }

  if (update.statusText !== undefined) {
    clearHeardGuess();
    showStatus(update.statusText);
  }

  if (update.heardText !== undefined) {
    showHeardGuess(update.heardText);
  }

  refreshDrillUi();
}

function showProgress() {
  if (drillState?.current) {
    $('prompt').textContent = drillState.promptText;
    $('progressPill').textContent = `${drillState.foundCount} / ${drillState.current.targets.size} found`;
  } else {
    $('progressPill').textContent = '--';
  }
}

// --- Screen wake lock (keeps the phone from locking mid-drill, which would pause it) ---
let wakeLock = null;
async function holdWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {}
}
function releaseWakeLock() {
  try { wakeLock?.release(); } catch {}
  wakeLock = null;
}

// --- Debug panel (?debug=1): what Gemini heard and said, tool calls, echo guard, connection ---
const DEBUG = query.has('debug');
function renderDebug(entries) {
  $('debugLog').textContent = entries.slice(-20).map((e) => `${e.at.padStart(5)} ${e.kind.padEnd(6)} ${e.text.trim()}`).join('\n');
}

// --- Gemini mode ---
function createGeminiDrill() {
  const drill = new GeminiDrill(drillState, WORKER_URL, DRILL_OPTIONS);
  drill.onUiUpdate = applyGeminiUiUpdate;
  drill.onFallbackToOffline = () => {
    clearHeardGuess();
    showStatus('Gemini disconnected. Switching to offline mode.');
    cleanupGemini();
    startOffline();
  };
  // Quiet too long, or the user said "pause" / "stop" / "quit".
  drill.onPause = (message) => {
    if (mode === 'gemini') pause(message);
  };
  if (DEBUG) {
    $('debugCard').hidden = false;
    drill.onLog = renderDebug;
  }
  window.__drill = drill;   // debugging hook
  return drill;
}

async function startGemini() {
  drillState = new DrillState();
  drillState.buildQueue();
  drillState.loadPrompt(0);

  holdWakeLock();
  geminiDrill = createGeminiDrill();

  showStatus('Initializing…');
  $('prompt').textContent = drillState.promptText;

  try {
    await geminiDrill.start();
    setMode('gemini');
    refreshDrillUi();
  } catch {
    cleanupGemini();
    startOffline();
  }
}

function cleanupGemini() {
  geminiDrill?.stop();
  geminiDrill = null;
}

// --- Offline mode ---
function startOffline() {
  if (!drillState) {
    drillState = new DrillState();
    drillState.buildQueue();
    drillState.loadPrompt(0);
  }

  offline = new OfflineFallback(drillState);
  offline.onStatusUpdate = (text) => {
    clearHeardGuess();
    showStatus(text);
    refreshDrillUi();
  };
  offline.onPause = () => {
    if (mode === 'offline') pause();
  };

  setMode('offline');
  refreshDrillUi();
  offline.start();
}

function cleanupOffline() {
  offline?.stop();
  offline = null;
}

// --- Pause / Resume ---
function pause(message = 'Paused. Tap Resume to continue.') {
  snapshot = drillState?.serialize() || null;
  if (mode === 'gemini') {
    cleanupGemini();
  } else if (mode === 'offline') {
    cleanupOffline();
  }
  releaseWakeLock();
  setMode('paused');
  clearHeardGuess();
  showStatus(message);
}

async function resume() {
  if (snapshot && !drillState) {
    drillState = new DrillState();
  }
  if (snapshot) {
    drillState.restore(snapshot);
  }
  refreshDrillUi();

  holdWakeLock();
  geminiDrill = createGeminiDrill();

  try {
    await geminiDrill.start();
    setMode('gemini');
  } catch {
    cleanupGemini();
    startOffline();
  }
}

// --- Button handlers ---
$('btnPrimary').addEventListener('click', async () => {
  // iOS only starts audio from inside the tap, before any await.
  if (mode === 'idle' || mode === 'paused') unlockAudio();
  switch (mode) {
    case 'idle':
      clearHeardGuess();
      showStatus('Connecting...');
      await startGemini();
      break;
    case 'gemini':
    case 'offline':
      pause();
      break;
    case 'paused':
      clearHeardGuess();
      showStatus('Reconnecting...');
      await resume();
      break;
  }
});

$('btnHint').addEventListener('click', () => {
  if (mode === 'gemini') {
    geminiDrill?.doHint();
  } else if (mode === 'offline') {
    offline?._doHint();
  }
});

$('btnSkip').addEventListener('click', () => {
  if (mode === 'gemini') {
    geminiDrill?.doSkip();
  } else if (mode === 'offline') {
    offline?.doSkip();
  }
});

// The phone locked or the app went to the background: pause rather than stream to a
// session the user can't hear (iOS suspends the audio anyway).
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (mode === 'gemini' || mode === 'offline')) {
    pause('Paused while the app was in the background. Tap Resume to continue.');
  }
});

// --- Init ---
updateUI();
renderFoundWords();
renderRecap();
