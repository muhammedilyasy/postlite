// Minimal Claude Messages API client for the video agents. Portable (fetch only): postlite has no runtime
// dependencies and the same core runs on Workers, so this talks to POST /v1/messages directly instead of
// pulling in the SDK. Structured outputs keep the reply a JSON object that matches the schema we send.
import { HttpError } from './errors.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const API_VERSION = '2026-10-21';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// USD per million tokens [input, output]; web search is billed per request.
const PRICES = {
  'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5], 'claude-fable-5-2': [8, 40],
};
const SEARCH_USD = 0.01;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function costUsd(model, usage = {}) {
  const [i, o] = PRICES[model] || PRICES[DEFAULT_MODEL];
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (input * i + (usage.output_tokens || 0) * o) / 1e6 + (usage.server_tool_use?.web_search_requests || 0) * SEARCH_USD;
}

export class ClaudeError extends HttpError {}

/**
 * @param {{apiKey:string, baseUrl?:string, model?:string, timeoutMs?:number, fetchImpl?:Function}} opts
 */
export function createClaude({ apiKey, baseUrl = 'https://api.anthropic.com', model = DEFAULT_MODEL, timeoutMs = 600000, fetchImpl = (...a) => fetch(...a) } = {}) {
  const configured = !!apiKey;

  async function post(body) {
    let last;
    for (let attempt = 0; attempt < 4; attempt++) {
      let res;
      try {
        res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': API_VERSION, 'anthropic-beta': FALLBACK_BETA },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        last = new ClaudeError(502, `Could not reach the Claude API: ${e.message}`);
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (res.ok && json) return json;
      const msg = json?.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
      // 429 / 5xx / 529 overloaded are worth retrying; 4xx means the request itself is wrong.
      if (res.status === 429 || res.status >= 500) {
        last = new ClaudeError(res.status === 429 ? 429 : 502, `Claude API: ${msg}`);
        const after = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 1500 * 2 ** attempt);
        continue;
      }
      throw new ClaudeError(res.status === 401 || res.status === 403 ? 502 : 400, `Claude API rejected the request (${res.status}): ${msg}`);
    }
    throw last;
  }

  /**
   * One structured answer. Returns { data, usage, cost_usd, model }.
   * research: allow the web search server tool (Claude decides when to search).
   */
  async function structured({ system, prompt, schema, research = false, effort = 'high', maxTokens = 16000 }) {
    if (!configured) throw new ClaudeError(409, 'Set ANTHROPIC_API_KEY on the server to use agents.');
    const messages = [{ role: 'user', content: prompt }];
    const body = {
      model, max_tokens: maxTokens, system, messages,
      output_config: { effort, format: { type: 'json_schema', schema } },
      fallbacks: 'default',
      ...(research ? { tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 5 }] } : {}),
    };
    const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 0 } };
    let res;
    // pause_turn: a long server-tool turn was paused; send the partial answer back so Claude continues.
    for (let turn = 0; turn < 5; turn++) {
      res = await post(body);
      const u = res.usage || {};
      for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) usage[k] += u[k] || 0;
      usage.server_tool_use.web_search_requests += u.server_tool_use?.web_search_requests || 0;
      if (res.stop_reason !== 'pause_turn') break;
      messages.push({ role: 'assistant', content: res.content });
    }
    const usedModel = res.model || model;
    const cost = costUsd(usedModel, usage);
    if (res.stop_reason === 'refusal') {
      throw Object.assign(new ClaudeError(422, `Claude declined to plan this video${res.stop_details?.explanation ? `: ${res.stop_details.explanation}` : '.'} Change the brief and try again.`), { usage, cost_usd: cost });
    }
    if (res.stop_reason === 'max_tokens') throw Object.assign(new ClaudeError(502, 'The plan was cut off (max_tokens). Try again.'), { usage, cost_usd: cost });
    const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    let data;
    try { data = JSON.parse(text); } catch { throw Object.assign(new ClaudeError(502, 'Claude returned something that is not JSON.'), { usage, cost_usd: cost }); }
    return { data, usage, cost_usd: cost, model: usedModel };
  }

  return { configured, model, structured };
}
