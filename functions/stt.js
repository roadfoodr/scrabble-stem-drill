// WebSocket proxy: browser <-> Deepgram streaming STT. Adds DEEPGRAM_API_KEY server-side.
// The client picks only the model and keyterms; everything else is fixed here.
//   /stt?model=nova3|flux&keyterm=WORD&keyterm=...
// Client -> upstream: binary audio (linear16, 16 kHz mono) and a few JSON control messages.
// Upstream -> client: Deepgram's JSON messages, unchanged.

const UPSTREAM = {
  nova3: {
    url: 'https://api.deepgram.com/v1/listen',
    params: {
      model: 'nova-3', encoding: 'linear16', sample_rate: '16000', channels: '1',
      interim_results: 'true', endpointing: '400', utterance_end_ms: '1000', vad_events: 'true',
      punctuate: 'false', smart_format: 'false',
    },
    controls: new Set(['Configure', 'CloseStream', 'KeepAlive', 'Finalize']),
  },
  flux: {
    url: 'https://api.deepgram.com/v2/listen',
    params: { model: 'flux-general-en', encoding: 'linear16', sample_rate: '16000' },
    controls: new Set(['Configure', 'CloseStream', 'ForceEndTurn']),
  },
};

const MAX_KEYTERMS = 60;

function cleanKeyterms(list) {
  const out = [];
  for (const k of list) {
    const t = String(k).trim();
    if (/^[A-Za-z][A-Za-z '-]{0,39}$/.test(t)) out.push(t);
    if (out.length >= MAX_KEYTERMS) break;
  }
  return out;
}

export async function onRequest({ request, env, waitUntil }) {
  if (request.headers.get('Upgrade') !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }
  const key = env.DEEPGRAM_API_KEY;
  if (!key) return new Response('DEEPGRAM_API_KEY not configured', { status: 500 });

  const reqUrl = new URL(request.url);
  const cfg = UPSTREAM[reqUrl.searchParams.get('model')] || UPSTREAM.nova3;
  const q = new URLSearchParams(cfg.params);
  // Nova-3 only: how long a pause ends an utterance (tunable for the car, 300-1500 ms).
  const ep = Number(reqUrl.searchParams.get('endpointing'));
  if (cfg === UPSTREAM.nova3 && ep >= 300 && ep <= 1500) q.set('endpointing', String(Math.round(ep)));
  for (const k of cleanKeyterms(reqUrl.searchParams.getAll('keyterm'))) q.append('keyterm', k);

  let upstreamResp;
  try {
    upstreamResp = await fetch(`${cfg.url}?${q}`, {
      headers: { Upgrade: 'websocket', Authorization: `Token ${key}` },
    });
  } catch (err) {
    console.error('[stt] upstream fetch failed', String(err));
    return new Response('Upstream connect failed', { status: 502 });
  }
  const upstream = upstreamResp.webSocket;
  if (!upstream) {
    console.error('[stt] upstream refused', upstreamResp.status);
    return new Response(`Upstream refused (${upstreamResp.status})`, { status: 502 });
  }
  upstream.accept();

  const [client, server] = Object.values(new WebSocketPair());
  server.accept();

  waitUntil(new Promise((resolve) => {
    server.addEventListener('close', resolve);
    upstream.addEventListener('close', resolve);
  }));

  server.addEventListener('message', async (e) => {
    try {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data);
        if (!cfg.controls.has(m?.type)) return;
        if (m.type === 'Configure') {
          const msg = { type: 'Configure', keyterms: cleanKeyterms(m.keyterms || []) };
          upstream.send(JSON.stringify(msg));
        } else {
          upstream.send(JSON.stringify({ type: m.type }));
        }
        return;
      }
      const data = e.data instanceof ArrayBuffer ? e.data : await e.data.arrayBuffer();
      if (data.byteLength > 0 && data.byteLength <= 32000) upstream.send(data);
    } catch (err) {
      console.error('[stt] client->upstream', String(err));
    }
  });

  upstream.addEventListener('message', async (e) => {
    try {
      const data = typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data instanceof ArrayBuffer ? e.data : await e.data.arrayBuffer());
      server.send(data);
    } catch (err) {
      console.error('[stt] upstream->client', String(err));
    }
  });

  const closeBoth = (code, reason) => {
    const c = code === 1005 || code === 1006 || !code ? 1000 : code;
    try { server.close(c, reason || ''); } catch {}
    try { upstream.close(c, reason || ''); } catch {}
  };
  server.addEventListener('close', (e) => closeBoth(e.code, e.reason));
  upstream.addEventListener('close', (e) => {
    if (e.code !== 1000) console.warn('[stt] upstream closed', e.code, e.reason);
    closeBoth(e.code, e.reason);
  });

  return new Response(null, { status: 101, webSocket: client });
}
