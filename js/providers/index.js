// Provider registry. Defaults, overridable per query string for A/B tests on the phone:
//   ?stt=deepgram|webspeech|inject   &sttmodel=nova3|flux
//   ?tts=deepgram|gemini|webspeech   &voice=elise|hannah|...|Kore|...
//   ?chat=anthropic|none
import { DeepgramStt } from './deepgram-stt.js';
import { WebSpeechStt } from './webspeech-stt.js';
import { InjectStt } from './inject-stt.js';
import { RemoteTts } from './remote-tts.js';
import { WebSpeechTts } from './webspeech-tts.js';
import { AnthropicChat } from './anthropic-chat.js';

//   &endpointing=600   (Nova-3 pause, ms, that ends an utterance; 300-1500)
export const DEFAULTS = { stt: 'deepgram', sttmodel: 'nova3', endpointing: '', tts: 'deepgram', voice: '', chat: 'anthropic' };

export function readConfig(search = location.search) {
  const q = new URLSearchParams(search);
  const cfg = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (q.get(k)) cfg[k] = q.get(k);
  return cfg;
}

export function createStt(cfg) {
  switch (cfg.stt) {
    case 'webspeech': return new WebSpeechStt();
    case 'inject': return new InjectStt();
    default: return new DeepgramStt({ model: cfg.sttmodel === 'flux' ? 'flux' : 'nova3', endpointing: cfg.endpointing || null });
  }
}

export function createTts(cfg) {
  switch (cfg.tts) {
    case 'webspeech': return new WebSpeechTts();
    case 'gemini': return new RemoteTts({ provider: 'gemini', voice: cfg.voice || undefined });
    default: return new RemoteTts({ provider: 'deepgram', voice: cfg.voice || undefined });
  }
}

export function createChat(cfg) {
  return cfg.chat === 'none' ? null : new AnthropicChat();
}

// Everything the DrillController needs, including the per-component fallbacks.
export function createProviders(cfg = readConfig()) {
  return {
    stt: createStt(cfg),
    tts: createTts(cfg),
    chat: createChat(cfg),
    fallbackStt: WebSpeechStt.available ? () => new WebSpeechStt() : null,
    fallbackTts: () => new WebSpeechTts(),
  };
}
