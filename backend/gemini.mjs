import {
  ANALYSIS_SCHEMA,
  SYSTEM_INSTRUCTION,
  validateAnalysisResult,
} from '../src/analysis-contract.mjs';

export { SYSTEM_INSTRUCTION };

export async function generateGeminiAnalysis(
  input,
  { apiKey, model, fetcher = fetch, signal } = {},
) {
  if (!apiKey || !model)
    throw Object.assign(
      new Error(
        'AI analysis is not connected yet. Ask your project team to set it up, or enter your own estimate.',
      ),
      { status: 503, code: 'AI_NOT_CONFIGURED' },
    );
  const modelId = model.replace(/^models\//, '');
  if (!/^[A-Za-z0-9._-]+$/.test(modelId))
    throw Object.assign(new Error('The analysis model is not configured correctly.'), {
      status: 503,
      code: 'AI_NOT_CONFIGURED',
    });
  const { attachment, ...context } = input;
  const parts = [{ text: JSON.stringify({ currentTime: new Date().toISOString(), ...context }) }];
  if (attachment)
    parts.push(
      { text: `Assignment attachment: ${attachment.name}` },
      { inlineData: { mimeType: 'application/pdf', data: attachment.data } },
    );
  let response;
  try {
    response = await fetcher(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: ANALYSIS_SCHEMA,
            maxOutputTokens: 5000,
            temperature: 0.2,
          },
        }),
        signal: AbortSignal.any([
          signal || new AbortController().signal,
          AbortSignal.timeout(60000),
        ]),
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Object.assign(
      new Error('The AI service did not respond in time. Please try again later.'),
      { status: 504, code: 'AI_UNAVAILABLE' },
    );
  }
  if (!response.ok) {
    const limited = response.status === 429;
    throw Object.assign(
      new Error(
        limited
          ? 'The AI service has reached its usage limit. Please try again later or enter your own estimate.'
          : 'The AI service could not process this assignment. Ask your project team to check its model access.',
      ),
      { status: limited ? 429 : 502, code: limited ? 'AI_RATE_LIMITED' : 'AI_PROVIDER_ERROR' },
    );
  }
  const data = await response.json();
  const candidate = data.candidates?.[0];
  if (!candidate || !['STOP', undefined].includes(candidate.finishReason))
    throw Object.assign(
      new Error(
        'The AI did not return a complete task draft. Try a shorter document or clearer instructions.',
      ),
      { status: 502, code: 'AI_INCOMPLETE' },
    );
  const output =
    candidate.content?.parts
      ?.filter((part) => !part.thought)
      .map((part) => part.text || '')
      .join('') || '';
  try {
    return validateAnalysisResult(JSON.parse(output));
  } catch {
    throw Object.assign(
      new Error(
        'The AI returned an inconsistent task draft. Please analyze again or enter your own estimate.',
      ),
      { status: 502, code: 'AI_INVALID_RESULT' },
    );
  }
}
