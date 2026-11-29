// Optional "bring your own key" AI connection. Any OpenAI-compatible chat
// completions API works; TAMU AI Chat is the default. The key stays on this
// device and is sent only to the base URL the user entered.
import {
  ANALYSIS_SCHEMA,
  SYSTEM_INSTRUCTION,
  compactAnalysis,
  validateAnalysisInput,
  validateAnalysisResult,
} from './analysis-contract.mjs';

export const AI_PRESETS = Object.freeze({
  tamu: {
    label: 'TAMU AI Chat',
    baseUrl: 'https://chat-api.tamu.ai/openai',
    keyHelp:
      'Sign in to TAMU AI Chat with your NetID and create an API key in your account settings. Then choose Test & load models.',
    infoUrl:
      'https://www.it.tamu.edu/services/services-by-category/communication-and-collaboration/tamu-ai-chat.html',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    keyHelp: 'Create a key at platform.openai.com → API keys.',
    infoUrl: 'https://platform.openai.com/api-keys',
  },
  custom: {
    label: 'Other (OpenAI-compatible)',
    baseUrl: '',
    keyHelp: 'Use the base URL that ends before /chat/completions.',
    infoUrl: '',
  },
});
export const DEFAULT_AI_CONNECTION = Object.freeze({
  preset: 'tamu',
  baseUrl: AI_PRESETS.tamu.baseUrl,
  apiKey: '',
  model: '',
});
const STORAGE_KEY = 'wacAiConnection';
const hasChromeStorage = () => Boolean(globalThis.chrome?.storage?.local);

export function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new Error('Enter a valid API base URL, for example https://chat-api.tamu.ai/openai.');
  }
  if (url.protocol !== 'https:') throw new Error('The AI API must use a secure https:// address.');
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+(chat\/completions|models)?\/*$/, '');
  return url.href.replace(/\/$/, '');
}
export function validateConnection(input = {}) {
  const preset = Object.hasOwn(AI_PRESETS, input.preset) ? input.preset : 'custom';
  const apiKey = String(input.apiKey || '').trim();
  if (!apiKey) throw new Error('Paste your API key first.');
  if (apiKey.length > 500 || /\s/.test(apiKey)) throw new Error('That API key looks invalid.');
  const model = String(input.model || '').trim();
  if (model.length > 200) throw new Error('Choose a shorter model name.');
  return { preset, baseUrl: normalizeBaseUrl(input.baseUrl), apiKey, model };
}
export async function loadConnection() {
  const raw = hasChromeStorage()
    ? (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY]
    : JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || 'null');
  return raw?.apiKey ? { ...DEFAULT_AI_CONNECTION, ...raw } : null;
}
export async function saveConnection(connection) {
  const value = validateConnection(connection);
  if (!value.model) throw new Error('Choose a model before saving.');
  if (hasChromeStorage()) await chrome.storage.local.set({ [STORAGE_KEY]: value });
  else globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(value));
  return value;
}
export async function clearConnection() {
  if (hasChromeStorage()) await chrome.storage.local.remove(STORAGE_KEY);
  else globalThis.localStorage?.removeItem(STORAGE_KEY);
}
export function maskKey(key = '') {
  return key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '••••';
}

async function call(
  connection,
  path,
  init = {},
  { signal, fetcher = fetch, timeout = 70000 } = {},
) {
  let response;
  try {
    response = await fetcher(`${connection.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.any([
        signal || new AbortController().signal,
        AbortSignal.timeout(timeout),
      ]),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(
      error?.name === 'TimeoutError'
        ? 'The AI service took too long to answer. Try again, or enter your own estimate.'
        : 'WAC could not reach the AI service. Check the base URL and your connection.',
    );
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = String(body?.error?.message || body?.detail || body?.message || '').slice(
      0,
      200,
    );
    const message =
      response.status === 401 || response.status === 403
        ? 'The AI service rejected this API key. Check or regenerate it.'
        : response.status === 429
          ? 'The AI service usage limit was reached. Try again later.'
          : response.status === 404
            ? 'The AI service address or model was not found. Check the base URL and model.'
            : `The AI service returned an error (${response.status}).`;
    throw Object.assign(new Error(detail ? `${message} ${detail}` : message), {
      status: response.status,
    });
  }
  if (!body) throw new Error('The AI service returned an unreadable response.');
  return body;
}

export async function listModels(connection, options = {}) {
  const value = validateConnection(connection);
  const body = await call(value, '/models', { method: 'GET' }, { ...options, timeout: 20000 });
  const items = Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : [];
  const ids = [
    ...new Set(
      items
        .map((item) => (typeof item === 'string' ? item : item?.id))
        .filter((id) => typeof id === 'string' && id && id.length <= 200),
    ),
  ];
  if (!ids.length) throw new Error('No models were returned for this key.');
  return ids.sort(rankModel);
}
// Put the strongest general-purpose models first so the default pick is sensible.
function modelScore(id) {
  const name = id.toLowerCase();
  const order = [
    /opus/,
    /sonnet/,
    /gpt-5|gpt-4\.1|gpt-4o(?!-mini)/,
    /gemini.*pro/,
    /claude/,
    /gpt/,
    /gemini/,
  ];
  const index = order.findIndex((pattern) => pattern.test(name));
  const penalty = /embed|whisper|tts|image|dall|vision-only|moderation/.test(name) ? 100 : 0;
  return (index === -1 ? order.length : index) + penalty;
}
function rankModel(a, b) {
  return modelScore(a) - modelScore(b) || b.localeCompare(a, 'en', { numeric: true });
}

export function extractJson(content) {
  const text = Array.isArray(content)
    ? content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('')
    : String(content || '');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const source = fenced ? fenced[1] : text;
  const start = source.indexOf('{'),
    end = source.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('No JSON object in the AI response.');
  return JSON.parse(source.slice(start, end + 1));
}
// Models are often slightly off on arithmetic. Repair the totals instead of
// rejecting an otherwise useful draft, then run the shared strict validator.
export function repairAnalysis(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const result = { ...raw, estimate: { ...(raw.estimate || {}) } };
  const round = (n, min, max) => Math.min(max, Math.max(min, Math.round(Number(n) || 0)));
  if (Array.isArray(result.steps)) {
    result.steps = result.steps
      .slice(0, 30)
      .filter((step) => step && String(step.title || '').trim())
      .map((step) => ({
        title: String(step.title).slice(0, 160),
        minutes: round(step.minutes, 5, 2400),
      }));
    let total = result.steps.reduce((n, s) => n + s.minutes, 0);
    if (total > 2400) {
      const scale = 2400 / total;
      result.steps = result.steps.map((s) => ({
        ...s,
        minutes: Math.max(5, Math.floor(s.minutes * scale)),
      }));
      total = result.steps.reduce((n, s) => n + s.minutes, 0);
    }
    if (total < 15 && result.steps.length) {
      result.steps[result.steps.length - 1].minutes += 15 - total;
      total = 15;
    }
    result.estimate.minutes = total;
    const low = round(result.estimate.lowMinutes ?? total * 0.9, 5, 2880);
    const high = round(result.estimate.highMinutes ?? total * 1.1, 15, 2880);
    result.estimate.lowMinutes = Math.min(low, total);
    result.estimate.highMinutes = Math.max(high, total);
  }
  for (const key of ['reasons', 'assumptions', 'questions'])
    result[key] = Array.isArray(result[key])
      ? result[key]
          .filter((line) => typeof line === 'string' && line.trim())
          .slice(0, 12)
          .map((line) => line.slice(0, 600))
      : [];
  if (typeof result.summary === 'string') result.summary = result.summary.slice(0, 1200);
  if (typeof result.title === 'string') result.title = result.title.slice(0, 160);
  if (result.suggestedBlockMinutes != null)
    result.suggestedBlockMinutes = round(result.suggestedBlockMinutes, 5, 240);
  if (result.deadline === '') result.deadline = null;
  return result;
}

export async function analyzeWithConnection(input, connection, options = {}) {
  const payload = validateAnalysisInput(input);
  const value = validateConnection(connection);
  if (!value.model) throw new Error('Choose an AI model in Settings → AI assistant.');
  const { attachment, ...context } = payload;
  const request = (withFile) => {
    const userText = [
      'Create the task draft for this assignment. Respond with one JSON object that matches this JSON Schema exactly, and nothing else.',
      JSON.stringify(ANALYSIS_SCHEMA),
      'Context:',
      JSON.stringify({ currentTime: new Date().toISOString(), ...context }),
      attachment && !withFile
        ? `A PDF named "${attachment.name}" was attached but could not be sent. Mention in assumptions that only the pasted text was used.`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const content = withFile
      ? [
          { type: 'text', text: userText },
          {
            type: 'file',
            file: {
              filename: attachment.name,
              file_data: `data:application/pdf;base64,${attachment.data}`,
            },
          },
        ]
      : userText;
    return call(
      value,
      '/chat/completions',
      {
        method: 'POST',
        body: JSON.stringify({
          model: value.model,
          temperature: 0.2,
          max_tokens: 5000,
          stream: false,
          messages: [
            { role: 'system', content: SYSTEM_INSTRUCTION },
            { role: 'user', content },
          ],
        }),
      },
      options,
    );
  };
  let body;
  try {
    body = await request(Boolean(attachment));
  } catch (error) {
    // Some compatible APIs do not accept file parts. Retry with text only.
    if (!attachment || ![400, 415, 422].includes(error.status) || !payload.text) throw error;
    body = await request(false);
  }
  const message = body.choices?.[0]?.message;
  let result;
  try {
    result = compactAnalysis(validateAnalysisResult(repairAnalysis(extractJson(message?.content))));
  } catch {
    throw new Error(
      'The AI returned an incomplete task draft. Analyze again, or enter your own estimate.',
    );
  }
  return {
    ...result,
    provider: 'connected',
    model: String(body.model || value.model).slice(0, 100),
    generatedAt: new Date().toISOString(),
  };
}
