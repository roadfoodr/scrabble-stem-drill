// Runtime TTS proxy. POST { text, provider?: 'deepgram'|'gemini', voice? }
// Returns raw PCM: linear16, 24 kHz, mono (header X-Sample-Rate). Deepgram streams;
// Gemini returns the whole clip at once.

const MAX_CHARS = 600;
const RATE = 24000;
const DEEPGRAM_VOICES = new Set(['elise', 'hannah', 'sienna', 'alexis', 'brooke', 'heather', 'haley', 'bree', 'brittany', 'kelsey', 'meghan', 'paige']);
const GEMINI_VOICES = new Set(['Kore', 'Aoede', 'Zephyr', 'Sulafat', 'Achernar', 'Puck', 'Charon']);
const GEMINI_MODEL = 'gemini-3.8-flash-tts';

const pcmHeaders = { 'Content-Type': 'application/octet-stream', 'X-Sample-Rate': String(RATE), 'Cache-Control': 'no-store' };

export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
  const text = String(body?.text || '').trim();
  if (!text || text.length > MAX_CHARS) return new Response('Text missing or too long', { status: 400 });
  const provider = body.provider === 'gemini' ? 'gemini' : 'deepgram';
  return provider === 'gemini' ? gemini(text, body.voice, env) : deepgram(text, body.voice, env);
}

async function deepgram(text, voice, env) {
  if (!env.DEEPGRAM_API_KEY) return new Response('DEEPGRAM_API_KEY not configured', { status: 500 });
  const v = DEEPGRAM_VOICES.has(voice) ? voice : 'elise';
  const q = new URLSearchParams({ model: `flux-${v}-en`, encoding: 'linear16', sample_rate: String(RATE) });
  const res = await fetch(`https://api.deepgram.com/v2/speak?${q}`, {
    method: 'POST',
    headers: { Authorization: `Token ${env.DEEPGRAM_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    console.error('[tts] deepgram', res.status, detail);
    return new Response(`Deepgram TTS failed (${res.status})`, { status: 502 });
  }
  // Stream straight through; the client strips a WAV header if one appears.
  return new Response(res.body, { headers: pcmHeaders });
}

async function gemini(text, voice, env) {
  if (!env.GEMINI_API_KEY) return new Response('GEMINI_API_KEY not configured', { status: 500 });
  const v = GEMINI_VOICES.has(voice) ? voice : 'Kore';
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v } } },
      },
    }),
  });
  const j = await res.json().catch(() => null);
  const b64 = j?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
  if (!res.ok || !b64) {
    console.error('[tts] gemini', res.status, JSON.stringify(j?.error || j).slice(0, 200));
    return new Response(`Gemini TTS failed (${res.status})`, { status: 502 });
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: pcmHeaders });
}
