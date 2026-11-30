// LLM side channel: Claude Haiku 5.5 via the Anthropic Messages API (raw fetch + SSE; the
// site has no build step, so no SDK bundle). POST { context, history, utterance }.
// Returns the reply as a plain-text stream (text deltas only).
// The model, token cap and system prompt are fixed here so the endpoint can't be used as a
// general-purpose relay, and the client never sends unfound words (outside the recap).

const MODEL = 'claude-haiku-5-5';
const MAX_UTTERANCE = 300;
const MAX_HISTORY = 6;

const W = (s) => String(s || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 15);
const words = (a) => (Array.isArray(a) ? a.slice(0, 20).map(W).filter(Boolean) : []);

function systemPrompt(ctx) {
  const stem = W(ctx.stem), letter = W(ctx.letter).slice(0, 1);
  const found = words(ctx.foundWords);
  const hinted = words(ctx.hintedWords);
  const total = Math.max(0, Math.min(20, Number(ctx.total) || 0));
  const remaining = Math.max(0, Math.min(20, Number(ctx.remainingCount) || 0));
  const lines = [
    'You are the voice of a hands-free Scrabble study drill that the player uses while driving.',
    'Your words are spoken aloud by text-to-speech to someone driving, so be brief: at most two short sentences and under 30 words in total. Plain spoken English only: no lists, markdown, parentheses, symbols, or chemical formulas, and no spelling unless asked.',
    'The drill: the player is given a six-letter stem plus one letter and names every valid seven-letter anagram (bingo). Code runs the drill; you only answer the side question or remark the player just made. You cannot change the score, mark words, skip, or give hints.',
    `Current challenge: ${stem} plus ${letter}. ${total} valid words in all.`,
    found.length ? `Found so far: ${found.join(', ')}.` : 'No words found yet.',
  ];
  if (hinted.length) lines.push(`Revealed by hints: ${hinted.join(', ')}.`);
  if (ctx.inRecap) {
    lines.push(`The challenge is over and every word has been read out: ${words(ctx.allWords).join(', ')}. You may discuss any of them.`);
    lines.push('The player moves on by saying "ready"; remind them if it fits.');
  } else {
    lines.push(`${remaining} words remain unfound. You do not know which ones, and you must never guess at, name, or hint at unfound words. If asked for help, say they can ask for a hint.`);
  }
  lines.push('Word meanings and Scrabble trivia are welcome. If you are unsure of a definition, say so in one short sentence rather than inventing one.');
  return lines.join('\n');
}

export async function onRequestPost({ request, env }) {
  if (!env.ANTHROPIC_API_KEY) return new Response('ANTHROPIC_API_KEY not configured', { status: 500 });
  let body;
  try { body = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
  const utterance = String(body?.utterance || '').trim().slice(0, MAX_UTTERANCE);
  if (!utterance) return new Response('Missing utterance', { status: 400 });

  const history = (Array.isArray(body.history) ? body.history : [])
    .slice(-MAX_HISTORY)
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_UTTERANCE) }));
  // Messages must alternate and start with a user turn.
  while (history.length && history[0].role !== 'user') history.shift();
  const messages = [...history, { role: 'user', content: utterance }];
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i].role === messages[i + 1].role) messages.splice(i, 1);
  }

  const upstream = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2026-10-21',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 120,
      stream: true,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      system: systemPrompt(body.context || {}),
      messages,
    }),
  });
  if (!upstream.ok || !upstream.body) {
    const detail = (await upstream.text().catch(() => '')).slice(0, 300);
    console.error('[chat] anthropic', upstream.status, detail);
    return new Response(`Chat failed (${upstream.status})`, { status: 502 });
  }

  // SSE -> plain text deltas.
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = '';
  const out = new TransformStream({
    transform(chunk, controller) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        let m;
        try { m = JSON.parse(line.slice(6)); } catch { continue; }
        if (m.type === 'content_block_delta' && m.delta?.type === 'text_delta') {
          controller.enqueue(enc.encode(m.delta.text));
        } else if (m.type === 'error') {
          console.error('[chat] stream error', JSON.stringify(m.error).slice(0, 200));
        } else if (m.type === 'message_delta' && m.delta?.stop_reason === 'refusal') {
          console.warn('[chat] refusal');
        }
      }
    },
  });
  return new Response(upstream.body.pipeThrough(out), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
