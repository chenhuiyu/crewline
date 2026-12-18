// Optional LLM layer (bring-your-own-key).
//
// Crewline runs end-to-end with NO key: agents fall back to deterministic
// extractive logic. If the user supplies a key, the Planner and Analyst
// upgrade to LLM reasoning with strict JSON-schema outputs. The key never
// leaves the browser/CLI process: calls go directly to the provider.
//
// Supported: Google Gemini (generativelanguage.googleapis.com) and any
// OpenAI-compatible chat-completions endpoint.

export class LLMClient {
  constructor({ provider = 'gemini', apiKey = '', model = '', baseUrl = '', fetchImpl = fetch } = {}) {
    this.provider = provider;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.model = model || (provider === 'gemini' ? 'gemini-2.0-flash' : 'gpt-4o-mini');
    this.calls = 0;
    this.tokens = 0;
  }

  get enabled() {
    return Boolean(this.apiKey);
  }

  // Ask for a JSON object; throws on transport/parse failure so the
  // orchestrator can fall back to the deterministic path.
  async json(system, user, { timeoutMs = 30000 } = {}) {
    if (!this.enabled) throw new Error('LLM not configured');
    this.calls += 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const text =
        this.provider === 'gemini'
          ? await this.#gemini(system, user, ctrl.signal)
          : await this.#openai(system, user, ctrl.signal);
      return parseJsonLoose(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async #gemini(system, user, signal) {
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent` +
      `?key=${encodeURIComponent(this.apiKey)}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
      }),
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = await res.json();
    this.tokens += data.usageMetadata?.totalTokenCount ?? 0;
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!text) throw new Error('Gemini returned empty response');
    return text;
  }

  async #openai(system, user, signal) {
    const base = (this.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const res = await this.fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const data = await res.json();
    this.tokens += data.usage?.total_tokens ?? 0;
    const text = data.choices?.[0]?.message?.content ?? '';
    if (!text) throw new Error('LLM returned empty response');
    return text;
  }
}

// Tolerant JSON extraction: handles code fences and surrounding prose.
export function parseJsonLoose(text) {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('Could not parse JSON from LLM output');
  }
}
