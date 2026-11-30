// One AudioContext for capture and playback, created and resumed inside a user gesture
// (iOS Safari only starts audio from a tap). Call unlockAudio() synchronously in the
// click handler, before any await.
let ctx = null;

export function getAudioContext() {
  if (!ctx || ctx.state === 'closed') {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC();
  }
  return ctx;
}

export function unlockAudio() {
  const c = getAudioContext();
  if (c.state === 'suspended') c.resume().catch(() => {});
  // A silent one-sample buffer starts the output path on older iOS versions.
  try {
    const b = c.createBuffer(1, 1, c.sampleRate);
    const s = c.createBufferSource();
    s.buffer = b;
    s.connect(c.destination);
    s.start(0);
  } catch {}
  return c;
}
