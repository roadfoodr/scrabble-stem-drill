import { DrillState } from './state.js';
import { DEFINITIONS } from './data.js';
import { DrillController } from './drill-controller.js';
import { createProviders, readConfig } from './providers/index.js';
import { unlockAudio } from './audio-context.js';

const $ = (id) => document.getElementById(id);

// --- State ---
let drillState = null;
let controller = null;
let snapshot = null;
let mode = 'idle'; // 'idle' | 'running' | 'paused'
let providerInfo = null;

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
      $('connPill').textContent = 'Voice: --';
      $('connPill').className = 'pill';
      $('prompt').textContent = 'Tap Start';
      showStatus('');
      clearHeardGuess();
      $('progressPill').textContent = '--';
      renderFoundWords();
      break;
    case 'running':
      btnPrimary.textContent = 'Pause';
      btnPrimary.className = 'danger';
      btnHint.disabled = recapPending;
      btnSkip.disabled = false;
      renderProviderPill();
      break;
    case 'paused':
      btnPrimary.textContent = 'Resume';
      btnPrimary.className = 'good';
      btnHint.disabled = true;
      btnSkip.disabled = true;
      $('connPill').textContent = 'Paused';
      $('connPill').className = 'pill';
      break;
  }
}

function renderProviderPill() {
  const pill = $('connPill');
  if (!providerInfo) { pill.textContent = 'Voice: starting'; pill.className = 'pill'; return; }
  const { stt, tts, chat, degraded } = providerInfo;
  pill.textContent = `${stt} · ${tts}${chat && chat !== 'none' ? ` · ${chat}` : ''}`;
  pill.className = degraded ? 'pill conn-offline' : 'pill conn-online';
}

function showStatus(text = '') {
  $('status').textContent = text;
}

function showHeardGuess(text = '', interim = false) {
  const el = $('heardGuess');
  el.textContent = text ? `Heard: ${text}` : '';
  el.classList.toggle('interim', !!interim);
  el.hidden = !text;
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

  if (!words.length) {
    container.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'found-empty';
    empty.textContent = 'No correct words yet.';
    container.appendChild(empty);
    return;
  }

  const emptyEl = container.querySelector('.found-empty');
  if (emptyEl) container.removeChild(emptyEl);

  const rendered = new Set([...container.querySelectorAll('.found-word')].map((el) => el.textContent));
  for (const word of words) {
    if (!rendered.has(word)) {
      const item = document.createElement('div');
      item.className = 'found-word found-word-new';
      item.textContent = word;
      container.appendChild(item);
      item.addEventListener('animationend', () => item.classList.remove('found-word-new'), { once: true });
    }
  }

  // The list was reset (new challenge): re-render from scratch.
  const nodes = [...container.querySelectorAll('.found-word')];
  if (nodes.length > words.length || nodes.some((n) => !words.includes(n.textContent))) {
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
  renderWordList($('recapFoundWords'), recap?.foundWords || [], 'No correct words found.', 'found-word-good');
  renderWordList($('recapMissedWords'), recap?.remainingWords || [], 'No missed words.', 'found-word-missed');
}

function showProgress() {
  if (drillState?.current) {
    $('prompt').textContent = drillState.promptText;
    $('progressPill').textContent = `${drillState.foundCount} / ${drillState.current.targets.size} found`;
  } else {
    $('progressPill').textContent = '--';
  }
}

function refreshDrillUi() {
  updateUI();
  showProgress();
  renderFoundWords();
  renderRecap();
}

function applyUiUpdate(update = {}) {
  if (update.clearHeard) clearHeardGuess();
  if (update.statusText !== undefined) showStatus(update.statusText);
  if (update.heardText !== undefined) showHeardGuess(update.heardText, update.interim);
  refreshDrillUi();
}

// --- Screen wake lock (keeps the phone from locking mid-drill, where it would auto-pause) ---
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

// --- Drill lifecycle ---
async function startController() {
  holdWakeLock();
  const providers = createProviders(readConfig());
  const q = new URLSearchParams(location.search);
  const options = {};
  const grace = Number(q.get('grace'));          // ms to wait for more speech before replying
  if (grace >= 0 && grace <= 3000 && q.has('grace')) options.graceMs = grace;
  controller = new DrillController({ state: drillState, ...providers, options });
  controller.onUi = applyUiUpdate;
  controller.onProviders = (info) => { providerInfo = info; renderProviderPill(); };
  // Quiet too long, or the user said "pause" / "stop" / "quit".
  controller.onPause = (message) => { if (mode === 'running') pause(message); };
  window.__drill = controller;  // debugging hook
  if (new URLSearchParams(location.search).has('debug')) {
    const pre = $('debugLog');
    $('debugCard').hidden = false;
    controller.onLog = (entries) => {
      pre.textContent = entries.slice(-15).map((e) => `${e.at} ${e.kind.padEnd(12)} ${e.text}`).join('\n');
    };
  }
  setMode('running');
  refreshDrillUi();
  await controller.start();
}

async function start() {
  drillState = new DrillState();
  drillState.buildQueue();
  drillState.loadPrompt(0);
  showStatus('Starting…');
  await startController();
}

function pause(message = 'Paused. Tap Resume to continue.') {
  snapshot = drillState?.serialize() || null;
  controller?.stop();
  controller = null;
  releaseWakeLock();
  setMode('paused');
  clearHeardGuess();
  showStatus(message);
}

async function resume() {
  if (snapshot) {
    if (!drillState) drillState = new DrillState();
    drillState.restore(snapshot);
  }
  clearHeardGuess();
  showStatus('');
  await startController();
}

// --- Button handlers ---
$('btnPrimary').addEventListener('click', () => {
  // Audio must be unlocked synchronously inside the tap (iOS).
  unlockAudio();
  try { if (typeof speechSynthesis !== 'undefined') speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch {}
  switch (mode) {
    case 'idle': start(); break;
    case 'running': pause(); break;
    case 'paused': resume(); break;
  }
});

$('btnHint').addEventListener('click', () => { if (mode === 'running') controller?.hint(); });
$('btnSkip').addEventListener('click', () => { if (mode === 'running') controller?.skip(); });

// Stop streaming when nobody can be speaking to the app (screen locked / tab hidden).
document.addEventListener('visibilitychange', () => {
  if (document.hidden && mode === 'running') pause('Paused while the screen was off. Tap Resume to continue.');
});

// --- Init ---
updateUI();
renderFoundWords();
renderRecap();
