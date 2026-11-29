import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeWithConnection,
  extractJson,
  listModels,
  normalizeBaseUrl,
  repairAnalysis,
  validateConnection,
} from '../src/ai-connection.mjs';

const connection = {
  preset: 'tamu',
  baseUrl: 'https://chat-api.tamu.ai/openai',
  apiKey: 'sk-test-123456',
  model: 'protected.Claude Opus',
};
const draft = {
  title: 'Literature review',
  type: 'writing',
  complexity: 'medium',
  deadline: null,
  summary: 'Read and synthesize five papers.',
  estimate: { minutes: 200, lowMinutes: 150, highMinutes: 260 },
  steps: [
    { title: 'Read papers', minutes: 120 },
    { title: 'Write synthesis', minutes: 90 },
  ],
  reasons: ['Several sources'],
  assumptions: [],
  questions: [],
  suggestedBlockMinutes: 50,
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('normalizes base URLs and requires https', () => {
  assert.equal(
    normalizeBaseUrl('https://chat-api.tamu.ai/openai/chat/completions'),
    'https://chat-api.tamu.ai/openai',
  );
  assert.equal(normalizeBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.throws(() => normalizeBaseUrl('http://example.com/v1'), /https/);
  assert.throws(() => validateConnection({ ...connection, apiKey: '' }), /API key/);
});

test('lists models with a bearer key and ranks stronger models first', async () => {
  let seen;
  const models = await listModels(connection, {
    fetcher: async (url, init) => {
      seen = { url, auth: init.headers.Authorization };
      return json({
        data: [{ id: 'text-embedding-3' }, { id: 'gpt-4o-mini' }, { id: 'claude-opus-4' }],
      });
    },
  });
  assert.equal(seen.url, 'https://chat-api.tamu.ai/openai/models');
  assert.equal(seen.auth, 'Bearer sk-test-123456');
  assert.equal(models[0], 'claude-opus-4');
  assert.equal(models.at(-1), 'text-embedding-3');
});

test('explains a rejected key', async () => {
  await assert.rejects(
    listModels(connection, { fetcher: async () => json({ detail: 'bad key' }, 401) }),
    /rejected this API key/,
  );
});

test('extracts fenced JSON and repairs step totals', () => {
  const parsed = extractJson('Here you go:\n```json\n' + JSON.stringify(draft) + '\n```');
  const repaired = repairAnalysis(parsed);
  assert.equal(repaired.estimate.minutes, 210);
  assert.ok(repaired.estimate.lowMinutes <= 210 && repaired.estimate.highMinutes >= 210);
});

test('analyzes through chat completions and labels the source', async () => {
  let body;
  const result = await analyzeWithConnection(
    { text: 'Write a literature review of five papers.', timeZone: 'America/Chicago' },
    connection,
    {
      fetcher: async (url, init) => {
        assert.equal(url, 'https://chat-api.tamu.ai/openai/chat/completions');
        body = JSON.parse(init.body);
        return json({
          model: connection.model,
          choices: [{ message: { content: JSON.stringify(draft) } }],
        });
      },
    },
  );
  assert.equal(body.model, connection.model);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(result.provider, 'connected');
  assert.equal(result.estimate.minutes, 210);
  assert.equal(result.suggestedBlockMinutes, 50);
});

test('retries without the PDF when the API rejects file parts', async () => {
  const pdf = Buffer.from('%PDF-1.4 test');
  const calls = [];
  const result = await analyzeWithConnection(
    {
      text: 'Lab instructions',
      attachment: {
        name: 'lab.pdf',
        mimeType: 'application/pdf',
        size: pdf.length,
        data: pdf.toString('base64'),
      },
    },
    connection,
    {
      fetcher: async (url, init) => {
        const content = JSON.parse(init.body).messages[1].content;
        calls.push(Array.isArray(content));
        return calls.length === 1
          ? json({ error: { message: 'file parts unsupported' } }, 400)
          : json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
      },
    },
  );
  assert.deepEqual(calls, [true, false]);
  assert.equal(result.title, 'Literature review');
});

test('long AI drafts are trimmed for the side panel without breaking the totals', async () => {
  const long = 'This sentence is far too long for the narrow WAC side panel and keeps going on. ';
  const wordy = {
    ...draft,
    summary: long.repeat(6),
    steps: Array.from({ length: 10 }, (_, i) => ({ title: `Step ${i + 1} ${long}`, minutes: 20 })),
    estimate: { minutes: 200, lowMinutes: 150, highMinutes: 260 },
    reasons: [long, long, long, long],
    assumptions: [long, long, long],
    questions: [long, long],
  };
  const result = await analyzeWithConnection({ text: 'Long assignment' }, connection, {
    fetcher: async () => json({ choices: [{ message: { content: JSON.stringify(wordy) } }] }),
  });
  assert.ok(result.summary.length <= 200);
  assert.equal(result.steps.length, 6);
  assert.equal(result.steps.at(-1).title, 'Remaining work');
  assert.equal(
    result.steps.reduce((n, step) => n + step.minutes, 0),
    result.estimate.minutes,
  );
  assert.equal(result.reasons.length, 2);
  assert.equal(result.assumptions.length, 2);
  assert.equal(result.questions.length, 1);
  assert.ok(result.reasons.every((line) => line.length <= 120));
});

test('AI ranges are narrowed to about ten percent around the estimate', async () => {
  const result = await analyzeWithConnection({ text: 'Write a review.' }, connection, {
    fetcher: async () =>
      json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                ...draft,
                estimate: { minutes: 210, lowMinutes: 60, highMinutes: 600 },
              }),
            },
          },
        ],
      }),
  });
  assert.deepEqual(result.estimate, { minutes: 210, lowMinutes: 190, highMinutes: 230 });
});
