/**
 * ai-providers.js — talking to a language model with the reader's own key.
 *
 * One internal shape, two adapters, so nothing above this file ever sees a
 * provider's wire format. A tool is `{ name, description, schema }`; a turn is
 *
 *   { role: 'user', content }
 *   { role: 'assistant', text, toolCalls: [{ id, name, input }], raw? }
 *   { role: 'tool', results: [{ id, content, isError? }] }
 *
 * and every reply is `{ text, toolCalls, stop, model }`, with `stop` one of
 * 'tool' | 'end' | 'length' | 'refusal'. A tool call whose arguments did not
 * parse carries `input: null` and `invalid` holding what arrived, so the caller
 * can answer it with an error rather than run it.
 *
 * Two adapters cover every provider: the official SDK for Anthropic, and one
 * `fetch` for the OpenAI-compatible `chat/completions` that Gemini, Groq,
 * OpenRouter, Mistral and Ollama all answer. A key is handed in per call and
 * goes only to the address its provider names — never to another provider's,
 * and a custom address only ever gets the key typed for it (`ai.js`).
 */

/** Seconds a rate limit may ask for before giving up is the kinder answer. */
const MAX_WAIT = 60;

export const PROVIDERS = [
  {
    id: 'gemini', name: 'Google Gemini', kind: 'openai',
    base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    free: 'Free tier on the Flash models, no card needed.',
    keyUrl: 'https://aistudio.google.com/apikey',
    prefer: [/flash/],
    sendsTo: 'Google',
    terms: 'On the free tier, Google uses what you send to improve its products.',
  },
  {
    id: 'groq', name: 'Groq', kind: 'openai',
    base: 'https://api.groq.com/openai/v1',
    free: 'Free plan, about 30 requests and 8,000 tokens a minute.',
    keyUrl: 'https://console.groq.com/keys',
    prefer: [/gpt-oss-120b/, /llama-3\.3-70b/],
    sendsTo: 'Groq',
  },
  {
    id: 'openrouter', name: 'OpenRouter', kind: 'openai',
    base: 'https://openrouter.ai/api/v1',
    free: 'Models ending in :free, about 50 requests a day — NVIDIA’s Nemotron among them.',
    keyUrl: 'https://openrouter.ai/keys',
    prefer: [/nemotron.*:free$/, /:free$/],
    // A model that cannot call a tool cannot make a chart, so it is not offered.
    toolsOnly: true,
    sendsTo: 'OpenRouter and the company that runs the model you pick',
  },
  {
    id: 'mistral', name: 'Mistral', kind: 'openai',
    base: 'https://api.mistral.ai/v1',
    free: 'Free Experiment plan, no card needed.',
    keyUrl: 'https://console.mistral.ai/api-keys',
    prefer: [/^mistral-small-latest$/, /^mistral-medium-latest$/, /^mistral-large-latest$/],
    sendsTo: 'Mistral',
  },
  {
    id: 'ollama', name: 'Ollama, on this computer', kind: 'openai',
    base: 'http://localhost:11434/v1',
    free: 'Free, and nothing leaves your computer.',
    keyless: true,
    setup: 'Start Ollama with OLLAMA_ORIGINS set to this site’s address, or the browser cannot reach it.',
    sendsTo: null,
  },
  {
    id: 'anthropic', name: 'Anthropic Claude', kind: 'anthropic',
    base: 'https://api.anthropic.com',
    keyUrl: 'https://platform.claude.com/settings/keys',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    sendsTo: 'Anthropic',
  },
  {
    id: 'custom', name: 'Custom (OpenAI-compatible)', kind: 'openai',
    base: null,
    sendsTo: 'the address you enter',
  },
  {
    id: 'nvidia', name: 'NVIDIA',
    unavailable: 'NVIDIA’s API does not allow calls from a web page, so this site cannot reach it. Its Nemotron models are on OpenRouter, or put your own proxy under Custom.',
  },
];

export const providerById = (id) => PROVIDERS.find((p) => p.id === id) || null;

export class AiError extends Error {
  /** @param {'key'|'rate'|'tools'|'network'|'setup'|'other'} kind */
  constructor(message, kind = 'other', extra = {}) {
    super(message);
    this.name = 'AiError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

/**
 * A custom address: https anywhere, plain http only on this computer, and no
 * credentials in the URL. Answers `{ ok, base }` or `{ ok: false, message }`.
 */
export function checkBase(text) {
  let u;
  try { u = new URL(String(text || '').trim()); } catch {
    return { ok: false, message: 'Enter the address of an OpenAI-compatible API, such as https://example.com/v1.' };
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.username || u.password) return { ok: false, message: 'Leave the name and password out of the address; the key goes in the key box.' };
  if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) {
    return { ok: true, base: (u.origin + u.pathname).replace(/\/+$/, '') };
  }
  return {
    ok: false,
    message: u.protocol === 'http:'
      ? 'Plain http: only works for this computer (localhost). Use https:.'
      : 'Only https: addresses, or http://localhost, can be used.',
  };
}

const baseOf = (p, cfg) => (p.id === 'custom' ? cfg.base : p.base);

/** Models that are not for chat, by the names providers give them. */
const NOT_CHAT = /embed|whisper|tts|transcri|audio|speech|image|imagen|veo|moderation|guard|rerank|aqa|ocr|dall-e|davinci|babbage/i;

/**
 * The models a provider offers, as `[{ id, free }]`, asked of the provider
 * rather than written down here: names change faster than this file does.
 */
export async function listModels(cfg) {
  const p = providerById(cfg.provider);
  if (!p || p.unavailable) return [];
  if (p.models) return p.models.map((id) => ({ id, free: false }));
  needKey(p, cfg);
  const json = await call(p, `${baseOf(p, cfg)}/models`, cfg.key, { method: 'GET' });
  const rows = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
  return rows
    .filter((r) => r && typeof r.id === 'string')
    .filter((r) => !p.toolsOnly || (Array.isArray(r.supported_parameters) && r.supported_parameters.includes('tools')))
    .map((r) => r.id.replace(/^models\//, ''))
    .filter((id) => !NOT_CHAT.test(id))
    .sort()
    .map((id) => ({ id, free: p.id === 'openrouter' && /:free$/.test(id) }));
}

/** The model to start on: the provider's preference when it is offered, the first otherwise. */
export function suggestModel(providerId, models) {
  const p = providerById(providerId);
  for (const re of (p && p.prefer) || []) {
    const hit = models.find((m) => re.test(m.id));
    if (hit) return hit.id;
  }
  return models.length ? models[0].id : '';
}

/**
 * One turn: send the conversation, get the reply in the shape above.
 *
 * A rate limit is waited out once, for as long as the provider asks and no
 * longer than `MAX_WAIT`, with `onWait(seconds)` told first so the page can
 * say so. A second limit is the provider's answer and is returned as one.
 *
 * @param {{ provider: string, model?: string, key?: string, base?: string }} cfg
 * @param {{ system?: string, messages: object[], tools?: object[], maxTokens?: number, effort?: string }} req
 */
export async function chat(cfg, req, { onWait, signal } = {}) {
  const p = providerById(cfg.provider);
  if (!p) throw new AiError('Choose an AI provider first.', 'setup');
  if (p.unavailable) throw new AiError(p.unavailable, 'setup');
  needKey(p, cfg);
  if (p.id === 'custom' && !checkBase(cfg.base).ok) throw new AiError('Enter the address of your API first.', 'setup');
  if (p.kind === 'openai' && !cfg.model) throw new AiError('Choose a model first.', 'setup');
  const run = p.kind === 'anthropic' ? anthropicChat : openaiChat;
  try {
    return await run(p, cfg, req, signal);
  } catch (e) {
    if (!(e instanceof AiError) || e.kind !== 'rate') throw e;
    if (e.retryAfter > MAX_WAIT) {
      throw new AiError(`${p.name} asks to wait ${e.retryAfter} seconds before the next request. Try again then.`, 'rate', { retryAfter: e.retryAfter });
    }
    if (onWait) onWait(e.retryAfter);
    await sleep(e.retryAfter * 1000, signal);
    return run(p, cfg, req, signal);
  }
}

/** A one-word request, to show the key and the model work. Sends almost nothing. */
export async function testConnection(cfg) {
  const t0 = performance.now();
  const reply = await chat(cfg, {
    system: 'Reply with the single word OK.',
    messages: [{ role: 'user', content: 'Say OK.' }],
    maxTokens: 512,
    effort: 'low',
  });
  return { ms: Math.round(performance.now() - t0), model: reply.model, text: reply.text };
}

function needKey(p, cfg) {
  if (!p.keyless && !cfg.key) throw new AiError(`Add your ${p.name} key first.`, 'key');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/** `Retry-After` is seconds or a date; absent, a few seconds is a fair guess. */
function retrySeconds(header) {
  if (!header) return 5;
  const n = Number(header);
  if (Number.isFinite(n)) return Math.max(1, Math.ceil(n));
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(1, Math.ceil((at - Date.now()) / 1000)) : 5;
}

function unreachable(p) {
  if (p.id === 'ollama') return 'Could not reach Ollama on this computer. Is it running, with OLLAMA_ORIGINS set to this site’s address?';
  return `Could not reach ${p.name}. Check your connection; if it keeps failing, the service may not accept calls from a web page.`;
}

const NO_TOOLS = /(does not|doesn'?t|not) support.{0,40}tool|tool.{0,40}(not supported|unsupported)|no endpoints found that support tool/i;

function httpError(p, status, body, retryAfter) {
  let detail = '';
  try {
    const j = JSON.parse(body);
    const e = Array.isArray(j) ? j[0] && j[0].error : j.error;
    detail = (e && (e.message || (typeof e === 'string' && e))) || j.message || '';
  } catch { detail = body; }
  detail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (status === 401 || status === 403) {
    return new AiError(`${p.name} turned the key down (${status}). Check it, or make a new one.`, 'key', { status });
  }
  if (status === 429 || status === 413) {
    return new AiError(`${p.name} is limiting requests right now.`, 'rate', { status, retryAfter: retrySeconds(retryAfter) });
  }
  if ([400, 404, 422].includes(status) && NO_TOOLS.test(detail)) {
    return new AiError('This model can’t use tools. Pick another.', 'tools', { status });
  }
  return new AiError(`${p.name} answered ${status}${detail ? `: ${detail}` : '.'}`, 'other', { status });
}

/* ── OpenAI-compatible ──────────────────────────────────────────────────── */

async function call(p, url, key, init, signal) {
  let res;
  try {
    res = await fetch(url, {
      ...init,
      signal,
      // A key is the only credential; no cookie of this site's goes anywhere.
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new AiError(unreachable(p), 'network');
  }
  if (res.ok) return res.json();
  const body = await res.text().catch(() => '');
  throw httpError(p, res.status, body, res.headers.get('retry-after'));
}

function toOpenAi(req) {
  const out = req.system ? [{ role: 'system', content: req.system }] : [];
  for (const m of req.messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const calls = m.toolCalls || [];
      out.push({
        role: 'assistant',
        content: calls.length ? (m.text || null) : (m.text || ''),
        ...(calls.length ? {
          tool_calls: calls.map((c) => ({
            id: c.id, type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.input || {}) },
          })),
        } : {}),
      });
    } else if (m.role === 'tool') {
      for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.content });
    }
  }
  return out;
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return { input: raw };
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? { input: v } : { input: null, invalid: String(raw) };
  } catch { return { input: null, invalid: String(raw) }; }
}

async function openaiChat(p, cfg, req, signal) {
  const body = { model: cfg.model, messages: toOpenAi(req), max_tokens: req.maxTokens || 4096 };
  if (req.tools && req.tools.length) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    body.tool_choice = 'auto';
  }
  const json = await call(p, `${baseOf(p, cfg)}/chat/completions`, cfg.key, { method: 'POST', body: JSON.stringify(body) }, signal);
  const choice = json.choices && json.choices[0];
  if (!choice) throw new AiError(`${p.name} sent back no answer.`, 'other');
  const m = choice.message || {};
  const toolCalls = (m.tool_calls || []).map((c, i) => ({
    id: c.id || `call_${i}`,
    name: c.function && c.function.name,
    ...parseArgs(c.function && c.function.arguments),
  }));
  // A call cut off by the length limit is not one to run.
  const stop = choice.finish_reason === 'length' ? 'length'
    : choice.finish_reason === 'content_filter' ? 'refusal'
      : toolCalls.length ? 'tool' : 'end';
  return { text: typeof m.content === 'string' ? m.content : '', toolCalls, stop, model: json.model || cfg.model };
}

/* ── Anthropic ──────────────────────────────────────────────────────────── */

let sdk = null;
// Loaded the first time a reader talks to Claude, and not before: 390KB that
// nobody using another provider should pay for. A failed load is not kept.
const loadSdk = () => (sdk ||= import('../../lib/anthropic-sdk.mjs').catch((e) => { sdk = null; throw e; }));

function toAnthropic(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      // Claude's own turns go back exactly as they came, thinking blocks and all.
      out.push({
        role: 'assistant',
        content: m.raw && m.raw.provider === 'anthropic' ? m.raw.content : [
          ...(m.text ? [{ type: 'text', text: m.text }] : []),
          ...(m.toolCalls || []).map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input || {} })),
        ],
      });
    } else if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })),
      });
    }
  }
  return out;
}

function fromAnthropic(message) {
  const stop = { tool_use: 'tool', max_tokens: 'length', model_context_window_exceeded: 'length', refusal: 'refusal' }[message.stop_reason] || 'end';
  const blocks = message.content || [];
  return {
    text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
    toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input })),
    stop,
    model: message.model,
    raw: { provider: 'anthropic', content: blocks },
  };
}

function anthropicError(p, e, A) {
  if (e instanceof A.AuthenticationError || e instanceof A.PermissionDeniedError) {
    return new AiError(`${p.name} turned the key down (${e.status}). Check it, or make a new one.`, 'key', { status: e.status });
  }
  if (e instanceof A.RateLimitError) {
    const h = e.headers && typeof e.headers.get === 'function' ? e.headers.get('retry-after') : null;
    return new AiError(`${p.name} is limiting requests right now.`, 'rate', { status: 429, retryAfter: retrySeconds(h) });
  }
  if (e instanceof A.APIConnectionError) return new AiError(unreachable(p), 'network');
  const detail = (e.error && e.error.error && e.error.error.message) || '';
  return new AiError(`${p.name} answered ${e.status}${detail ? `: ${detail}` : '.'}`, 'other', { status: e.status });
}

async function anthropicChat(p, cfg, req, signal) {
  let mod;
  try { mod = await loadSdk(); } catch {
    throw new AiError('Could not load the Claude client. Reload the page and try again.', 'network');
  }
  const A = mod.default;
  // Retries are ours, so a wait can be said out loud rather than happen silently.
  const client = new A({ apiKey: cfg.key, dangerouslyAllowBrowser: true, maxRetries: 0 });
  const model = cfg.model || p.models[0];
  // Haiku has no server-side fallback, and asking for one there is an error.
  const fallback = !/haiku/.test(model);
  const params = {
    model,
    max_tokens: req.maxTokens || 16000,
    ...(req.system ? { system: req.system } : {}),
    messages: toAnthropic(req.messages),
    thinking: { type: 'adaptive' },
    output_config: { effort: req.effort || 'medium' },
    cache_control: { type: 'ephemeral' },
    ...(req.tools && req.tools.length ? {
      tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true })),
    } : {}),
    ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return fromAnthropic(await client.beta.messages.stream(params, { signal }).finalMessage());
    } catch (e) {
      if (e instanceof A.APIUserAbortError) throw e;
      if (e instanceof A.APIError) throw anthropicError(p, e, A);
      // A tool input that would not parse, or a stream that dropped: ask again, twice at most.
      if (attempt >= 2) throw new AiError(unreachable(p), 'network');
    }
  }
}
