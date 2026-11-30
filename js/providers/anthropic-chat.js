// ChatProvider: Claude Haiku 5.5 through the /chat Pages Function. The server fixes the
// model and builds the system prompt from the drill context; this side streams the reply
// and hands each complete sentence to onSentence so speech can start early.
const TIMEOUT_MS = 10000;

export class AnthropicChat {
  constructor({ url = '/chat' } = {}) {
    this.label = 'Claude Haiku';
    this._url = url;
  }

  async reply({ context, history, utterance, onSentence }) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(this._url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context, history, utterance }),
        signal: abort.signal,
      });
      if (!res.ok || !res.body) throw new Error(`chat HTTP ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let full = '', pending = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const t = dec.decode(value, { stream: true });
        full += t;
        pending += t;
        // Emit finished sentences: end punctuation followed by whitespace.
        let m;
        while ((m = /^([\s\S]*?[.!?])\s+/.exec(pending))) {
          const s = m[1].trim();
          if (s) onSentence?.(s);
          pending = pending.slice(m[0].length);
        }
      }
      if (pending.trim()) onSentence?.(pending.trim());
      return full.trim();
    } finally {
      clearTimeout(timer);
    }
  }
}
