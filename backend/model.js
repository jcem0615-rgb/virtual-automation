// The thing that actually writes a draft.
//
// Until now this lived entirely outside the app: an n8n workflow called
// Ollama and posted the result back. That works, and it is still the better
// shape when there is a machine to run it on — but it means a deployment
// without n8n has desks that can never do anything, which is a strange thing
// to ship as an office full of agents.
//
// So the backend can call a model itself. One client, speaking the
// OpenAI chat-completions shape, because that is what nearly everything
// serves now: OpenAI, Groq, Together, OpenRouter, DeepSeek, Mistral — and
// Ollama, which exposes `/v1/chat/completions` alongside its own API. The
// same code therefore runs against a laptop's Ollama and against a hosted
// endpoint, and switching is a URL rather than a branch.
//
//   MODEL_BASE_URL   https://api.groq.com/openai/v1   (or http://ollama:11434/v1)
//   MODEL_NAME       llama-3.3-70b-versatile          (or llama3.1)
//   MODEL_API_KEY    only where the provider wants one
//
// With none of those set, `OLLAMA_URL` is honoured so an existing compose
// file keeps working without being edited.
//
// Nothing here decides whether a draft is sent. It writes words; the
// approval gate is untouched and still the only way anything reaches a
// customer.

const DEFAULT_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS ?? 60_000);

function baseUrl() {
  const explicit = (process.env.MODEL_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const ollama = (process.env.OLLAMA_URL ?? '').trim().replace(/\/+$/, '');
  return ollama ? `${ollama}/v1` : '';
}

export function modelName() {
  return (process.env.MODEL_NAME ?? process.env.OLLAMA_MODEL ?? 'llama3.1').trim();
}

/** Is there anywhere to send a prompt? */
export function modelConfigured() {
  return Boolean(baseUrl());
}

/** One line for the boot log, preflight and the dashboard. Never the key. */
export function describeModel() {
  const url = baseUrl();
  if (!url) return 'not configured';
  let host = url;
  try { host = new URL(url).host; } catch { /* keep the raw string */ }
  return `${modelName()} at ${host}${process.env.MODEL_API_KEY ? ' (with a key)' : ''}`;
}

/**
 * Ask for one completion. Returns the text, or throws with something a
 * person can act on — a model that is merely unreachable must not read as
 * a desk that had nothing to say.
 */
export async function complete({ system, user, maxTokens = 600, temperature = 0.4 }) {
  const url = baseUrl();
  if (!url) {
    throw new Error(
      'no model is configured: set MODEL_BASE_URL (and MODEL_NAME), '
      + 'or OLLAMA_URL for a local one');
  }

  const headers = { 'content-type': 'application/json' };
  if (process.env.MODEL_API_KEY) {
    headers.authorization = `Bearer ${process.env.MODEL_API_KEY}`;
  }

  const body = {
    model: modelName(),
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: user },
    ],
    max_tokens: maxTokens,
    temperature,
    stream: false,
  };

  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), DEFAULT_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${url}/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify(body), signal: control.signal,
    });
  } catch (err) {
    throw new Error(err.name === 'AbortError'
      ? `the model did not answer within ${Math.round(DEFAULT_TIMEOUT_MS / 1000)}s`
      : `could not reach the model: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  if (!response.ok) {
    // Providers put the useful sentence in different places; the raw body is
    // the one thing that is always there, so it goes in either way.
    let detail = text.slice(0, 300);
    try { detail = JSON.parse(text)?.error?.message ?? detail; } catch { /* raw */ }
    throw new Error(`the model refused (${response.status}): ${detail}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`the model returned something that is not JSON: ${text.slice(0, 200)}`);
  }

  const draft = parsed?.choices?.[0]?.message?.content?.trim();
  if (!draft) {
    // An empty completion is not an error to the provider but it is to us:
    // filing a blank draft would put an empty card in somebody's queue.
    throw new Error('the model returned an empty answer');
  }
  return draft;
}
