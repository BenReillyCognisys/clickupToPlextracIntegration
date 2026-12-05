// One place every QA-related Claude call goes through, so each run's real spend is
// measured and capped.
//
//   const meter = new CostMeter({ capGbp: 1.5 });
//   const { data, usage } = await callStructured({ meter, label: 'review', system, content, schema });
//
// * Model: QA_AI_MODEL (default claude-opus-5-5). Opus 5.5 always thinks; depth is set
//   with `effort` per call.
// * Structured output: the answer is JSON matching `schema` (output_config.format), so
//   nothing is parsed out of prose.
// * Streaming: long reviews would hit HTTP timeouts otherwise; finalMessage() gives the
//   whole answer.
// * Refusals: server-side fallbacks ("default") so a safety-classifier decline on a
//   pentest report (exploit write-ups trip them occasionally) is retried on a model
//   that will read it. A refusal that survives the chain throws.
// * Cost: every response's usage is priced by the model that actually served it
//   (a fallback may be cheaper) and added to the run's meter. Before each call the
//   meter caps max_tokens so the call can't take the run past its cap, and refuses
//   to start a call once the cap is reached (OverBudgetError) — the run then stops and
//   says so rather than running on.

const Anthropic = require('@anthropic-ai/sdk');

const MODEL = process.env.QA_AI_MODEL || 'claude-opus-5-5';
const GBP_PER_USD = Number(process.env.QA_GBP_PER_USD || 0.79);
const DEFAULT_CAP_GBP = Number(process.env.QA_COST_CAP_GBP || 1.5);

// USD per million tokens. Cache writes are 1.25x input (5-minute TTL).
const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
};
// Anything unknown is priced as Opus 4.8 (the dearest current non-Fable tier), so
// the meter never under-counts.
const FALLBACK_PRICE = PRICES['claude-opus-4-8'];

function priceOf(model) {
  const id = String(model || '');
  const key = Object.keys(PRICES).find((k) => id === k || id.startsWith(`${k}-`));
  return key ? PRICES[key] : FALLBACK_PRICE;
}

// USD for one response's usage.
function costOf(model, usage = {}) {
  const p = priceOf(model);
  const input = usage.input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const output = usage.output_tokens || 0;
  return (input * p.input + cacheWrite * p.input * 1.25 + cacheRead * p.cacheRead + output * p.output) / 1e6;
}

class OverBudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OverBudgetError';
  }
}

class CostMeter {
  constructor({ capGbp = DEFAULT_CAP_GBP } = {}) {
    this.capUsd = capGbp / GBP_PER_USD;
    this.calls = [];
  }

  get usd() { return this.calls.reduce((n, c) => n + c.usd, 0); }
  get gbp() { return this.usd * GBP_PER_USD; }
  get remainingUsd() { return Math.max(0, this.capUsd - this.usd); }

  record(label, model, usage) {
    const usd = costOf(model, usage);
    this.calls.push({
      label, model, usd,
      input_tokens: usage?.input_tokens || 0,
      output_tokens: usage?.output_tokens || 0,
      cache_read_input_tokens: usage?.cache_read_input_tokens || 0,
    });
    return usd;
  }

  // What the meter reports to the run record and Slack.
  summary() {
    return {
      usd: Number(this.usd.toFixed(4)),
      gbp: Number(this.gbp.toFixed(4)),
      cap_gbp: Number((this.capUsd * GBP_PER_USD).toFixed(2)),
      calls: this.calls.map((c) => ({ ...c, usd: Number(c.usd.toFixed(4)) })),
    };
  }
}

const formatGbp = (gbp) => `£${(gbp || 0).toFixed(2)}`;

let _client = null;
function client() {
  if (_client) return _client;
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set — required for AI QA');
  _client = new Anthropic();
  return _client;
}

// Rough input-token estimate for budgeting before a call (the real figure comes back
// in usage). Text is ~3.5 chars/token; a PDF page costs text plus an image.
function estimateInputTokens(system, content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  let tokens = Math.ceil(String(system || '').length / 3.5);
  for (const b of blocks) {
    if (b.type === 'text') tokens += Math.ceil(b.text.length / 3.5);
    else if (b.type === 'document') tokens += (b.estimated_pages || 10) * 2500;
    else if (b.type === 'image') tokens += 1600;
  }
  return tokens;
}

/**
 * One structured-output Claude call, metered.
 *
 * @param {object} args
 * @param {CostMeter} args.meter
 * @param {string} args.label            what the call is, for the cost breakdown
 * @param {string} args.system
 * @param {string|Array} args.content    user content (string or content blocks)
 * @param {object} args.schema           JSON schema the answer must match
 * @param {string} [args.effort='medium']
 * @param {number} [args.maxTokens=32000]
 * @param {object} [args.anthropic]      client override (tests)
 * @returns {Promise<{data: object, usage: object, model: string, usd: number}>}
 */
async function callStructured({
  meter, label, system, content, schema, effort = 'medium', maxTokens = 32000, anthropic,
}) {
  if (!meter) throw new Error('callStructured needs a CostMeter');
  const price = priceOf(MODEL);
  const inputUsd = (estimateInputTokens(system, content) * price.input) / 1e6;
  const spendable = meter.remainingUsd - inputUsd;
  if (spendable <= 0) {
    throw new OverBudgetError(`the £${(meter.capUsd * GBP_PER_USD).toFixed(2)} cost cap would be exceeded by "${label}"`);
  }
  // Never let one call's output take the run past its cap.
  const affordable = Math.floor((spendable * 1e6) / price.output);
  if (affordable < 2000) {
    throw new OverBudgetError(`not enough budget left under the cost cap for "${label}"`);
  }
  // Documents need the PDF support the API has built in; strip our estimate hint.
  const userContent = typeof content === 'string'
    ? content
    : content.map(({ estimated_pages, ...b }) => b);

  const stream = (anthropic || client()).beta.messages.stream({
    model: MODEL,
    max_tokens: Math.min(maxTokens, affordable),
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort, format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content: userContent }],
  });
  const response = await stream.finalMessage();
  const usd = meter.record(label, response.model || MODEL, response.usage);

  if (response.stop_reason === 'refusal') throw new Error(`Claude declined the ${label} request`);
  if (response.stop_reason === 'max_tokens') throw new Error(`Claude ran out of output tokens on ${label}`);
  const block = response.content.find((b) => b.type === 'text');
  if (!block) throw new Error(`Claude gave no answer for ${label}`);
  let data;
  try {
    data = JSON.parse(block.text);
  } catch {
    throw new Error(`Claude's ${label} answer was not JSON`);
  }
  return { data, usage: response.usage, model: response.model || MODEL, usd };
}

module.exports = {
  MODEL, GBP_PER_USD, PRICES, CostMeter, OverBudgetError, callStructured, costOf, priceOf, formatGbp,
  estimateInputTokens,
};
