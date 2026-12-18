// Tool layer: real external tools the Scout agents call.
// - Wikipedia OpenSearch + REST page summaries (en.wikipedia.org)
// - DuckDuckGo Instant Answer API (api.duckduckgo.com)
// Both are public, key-free and CORS-enabled, so the deployed demo works
// with zero setup. Every call goes through fetchWithTimeout and an
// allowlist check; failures throw typed errors the orchestrator can retry.

export const ALLOWED_HOSTS = new Set(['en.wikipedia.org', 'api.duckduckgo.com']);

export class ToolError extends Error {
  constructor(message, { retryable = true, status = null } = {}) {
    super(message);
    this.name = 'ToolError';
    this.retryable = retryable;
    this.status = status;
  }
}

export async function fetchWithTimeout(url, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const host = new URL(url).hostname;
  if (!ALLOWED_HOSTS.has(host)) {
    throw new ToolError(`Host not allowlisted: ${host}`, { retryable: false });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      // 429 / 5xx are worth retrying; other 4xx are not.
      throw new ToolError(`HTTP ${res.status} from ${host}`, {
        retryable: res.status === 429 || res.status >= 500,
        status: res.status,
      });
    }
    return await res.json();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (err.name === 'AbortError') {
      throw new ToolError(`Timed out after ${timeoutMs}ms: ${host}`, { retryable: true });
    }
    throw new ToolError(`Network error calling ${host}: ${err.message}`, { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

const UA = 'Crewline/1.0 (multi-agent research demo)';

// Full-text search Wikipedia (ranked results for arbitrary keyword queries;
// opensearch prefix-matching returns nothing for natural-language queries).
export async function wikipediaSearch(query, { limit = 4, ...opts } = {}) {
  const url =
    'https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&origin=*' +
    `&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`;
  const data = await fetchWithTimeout(url, opts);
  const hits = data?.query?.search ?? [];
  return hits.map((h) => ({
    title: h.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(h.title.replace(/ /g, '_'))}`,
  }));
}

// Fetch the lead extract for one Wikipedia page.
export async function wikipediaSummary(title, opts = {}) {
  const url =
    'https://en.wikipedia.org/api/rest_v1/page/summary/' +
    encodeURIComponent(title.replace(/ /g, '_'));
  const data = await fetchWithTimeout(url, opts);
  return {
    title: data.title ?? title,
    extract: (data.extract ?? '').trim(),
    url: data.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`,
  };
}

// DuckDuckGo Instant Answer: abstract + related topics as evidence snippets.
export async function duckduckgoAnswer(query, opts = {}) {
  const url =
    'https://api.duckduckgo.com/?format=json&no_html=1&skip_disambig=1&q=' +
    encodeURIComponent(query);
  const data = await fetchWithTimeout(url, opts);
  const out = [];
  if (data.AbstractText) {
    out.push({
      title: data.Heading || query,
      extract: data.AbstractText.trim(),
      url: data.AbstractURL || '',
    });
  }
  const related = (data.RelatedTopics ?? [])
    .filter((r) => r && r.Text && r.FirstURL)
    .slice(0, 3);
  for (const r of related) {
    out.push({ title: r.Text.split(' - ')[0].slice(0, 80), extract: r.Text.trim(), url: r.FirstURL });
  }
  return out;
}

// Default tool registry. Tests inject stubs with the same shape.
export const defaultTools = {
  wikipediaSearch,
  wikipediaSummary,
  duckduckgoAnswer,
};
