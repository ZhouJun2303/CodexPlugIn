'use strict';

// Model/effort metadata used by the gateway and conversation UI.
//
// DeepSeek API documentation (Thinking Mode / Responses API):
//   models: deepseek-flash, deepseek-v4-pro
//   thinking: none (off), low, high, max; default is high
//   Codex-style values map as: minimal -> low; medium/xhigh -> high;
//   ultra/persistent -> max/high.  The docs also map xhigh -> high.
// OpenAI Codex/API model documentation (as of 2026-12):
//   GPT-6.3 Astra and GPT-6.2 Sol require at least low (none is rejected)
//   and advertise low/medium/high/xhigh/max.  GPT-6 Sol/Luna/Terra and
//   GPT-6.1 Sol accept low..max (Terra/Luna also accept none).  The exact
//   advertised list can grow with future clients, so unknown values are
//   clamped through the official DeepSeek mapping instead of rejected.

const DEEPSEEK_EFFORTS = Object.freeze(['none', 'low', 'high', 'max']);
const DEEPSEEK_SELECTIONS = Object.freeze(['auto', ...DEEPSEEK_EFFORTS]);

const CODEX_MODEL_DEFAULTS = Object.freeze({
  'gpt-6.3-astra': 'medium',
  'gpt-6.2-sol': 'low',
  'gpt-6.2-astra': 'low',
  'gpt-6.1-sol': 'low',
  'gpt-6.1-terra': 'low',
  'gpt-6-astra': 'low',
  'gpt-6-sol': 'medium',
  'gpt-6-luna': 'medium',
  'gpt-6-cyber': 'medium',
  'codex-auto-review': 'medium',
});

const DEEPSEEK_MAP = Object.freeze({
  none: 'none',
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'high',
  max: 'max',
  ultra: 'max',
  persistent: 'high',
});

function cleanEffort(value) {
  return String(value == null ? '' : value).trim().toLowerCase().slice(0, 40);
}

function normalizeSelection(value) {
  const effort = cleanEffort(value);
  return DEEPSEEK_SELECTIONS.includes(effort) ? effort : 'auto';
}

function isDeepSeekModel(model) {
  return /(?:^|[\/\s_-])deepseek(?:[\/\s_.-]|$)/i.test(String(model || '').trim());
}

function isDeepSeekProvider(provider, extraModel) {
  if (!provider && !extraModel) return false;
  const text = [provider && provider.name, provider && provider.model, provider && provider.baseUrl,
    provider && provider.host, extraModel].filter(Boolean).join(' ');
  return /deepseek/i.test(text);
}

function codexDefaultEffort(model) {
  const key = String(model || '').trim().toLowerCase().replace(/^openai\//, '');
  if (CODEX_MODEL_DEFAULTS[key]) return CODEX_MODEL_DEFAULTS[key];
  if (/^codex-auto-review(?:[-._]|$)/i.test(key)) return 'medium';
  return '';
}

function mapEffortForDeepSeek(requested) {
  const effort = cleanEffort(requested);
  if (!effort) return 'high';
  return DEEPSEEK_MAP[effort] || 'high';
}

// Choose the effort sent to a DeepSeek endpoint.  A conversation's explicit
// selection wins over automatic matching.  A code-review request always uses
// the lowest thinking level, including when the conversation selected another
// value (or disabled thinking).
function chooseDeepSeekEffort(options) {
  const opts = options || {};
  if (opts.review) return 'low';
  const manual = normalizeSelection(opts.manual);
  if (manual !== 'auto') return manual;
  const requested = cleanEffort(opts.requested);
  if (requested) return mapEffortForDeepSeek(requested);
  const fallback = cleanEffort(opts.fallback);
  if (fallback && fallback !== 'auto') return mapEffortForDeepSeek(fallback);
  const modelDefault = codexDefaultEffort(opts.model);
  return modelDefault ? mapEffortForDeepSeek(modelDefault) : 'high';
}

function isReviewRequest(route, headers, parsed) {
  const meta = route && route.metadata ? route.metadata : {};
  const subagent = cleanEffort((headers && headers['x-openai-subagent']) || meta.subagentKind || '');
  const source = cleanEffort(meta.threadSource || '');
  if (subagent === 'review' || subagent === 'guardian' || subagent === 'guardian_review') return true;
  if (source === 'review' || source === 'code_review' || source === 'guardian_review') return true;
  if (cleanEffort(meta.requestKind) === 'review') return true;
  if (route && route.background) return true;
  const model = String(parsed && parsed.model || meta.model || '').trim();
  return /^(?:openai\/)?codex-auto-review(?:[-._]|$)/i.test(model);
}

module.exports = {
  DEEPSEEK_EFFORTS,
  DEEPSEEK_SELECTIONS,
  DEEPSEEK_MAP,
  CODEX_MODEL_DEFAULTS,
  cleanEffort,
  normalizeSelection,
  isDeepSeekModel,
  isDeepSeekProvider,
  codexDefaultEffort,
  mapEffortForDeepSeek,
  chooseDeepSeekEffort,
  isReviewRequest,
};
