// Orchestrator tests with stub tools — no network, deterministic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCrew, mapWithConcurrency } from '../src/orchestrator.js';
import { validatePlan, validateFindings, verifyFindings, supportScore } from '../src/agents.js';
import { Trace } from '../src/trace.js';

const noSleep = async () => {};

function stubTools(overrides = {}) {
  return {
    duckduckgoAnswer: async (q) => [
      {
        title: `About ${q}`,
        extract:
          `Multi-agent systems coordinate autonomous agents that communicate and ` +
          `negotiate to solve problems no single agent can solve alone (${q}). Reliability ` +
          `comes from retries, timeouts and verification of intermediate results. ` +
          `Enterprise teams use agent crews for operations triage and reporting.`,
        url: `https://example.org/ddg/${encodeURIComponent(q)}`,
      },
    ],
    wikipediaSearch: async (q) => [{ title: `Topic ${q}`, url: 'https://en.wikipedia.org/wiki/X' }],
    wikipediaSummary: async (title) => ({
      title,
      extract:
        `Enterprise deployments of multi-agent systems automate operations workflows ` +
        `such as ticket triage and incident response (${title}). The main challenges are ` +
        `orchestration reliability, tool failures, and keeping state consistent ` +
        `across agents under latency and rate limits. Mechanisms include message ` +
        `passing, shared blackboards and supervisor routing between specialist agents.`,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`,
    }),
    ...overrides,
  };
}

test('happy path: full pipeline produces a cited, verified brief', async () => {
  const result = await runCrew('How are multi-agent systems used in enterprise operations?', {
    tools: stubTools(),
    sleepImpl: noSleep,
  });
  assert.equal(result.status, 'complete');
  assert.ok(result.evidence.length >= 5, `evidence: ${result.evidence.length}`);
  assert.ok(result.findings.length >= 3, `findings: ${result.findings.length}`);
  assert.match(result.brief, /\[S\d+\]/);
  assert.match(result.brief, /## Run report/);
  // every finding cites real evidence
  const ids = new Set(result.evidence.map((e) => e.id));
  for (const f of result.findings) for (const c of f.cites) assert.ok(ids.has(c));
});

test('flaky tool: retry with backoff recovers', async () => {
  let calls = 0;
  const tools = stubTools({
    duckduckgoAnswer: async (q) => {
      calls += 1;
      if (calls <= 2) {
        const err = new Error('HTTP 503');
        err.retryable = true;
        throw err;
      }
      return stubTools().duckduckgoAnswer(q);
    },
  });
  const result = await runCrew('multi-agent reliability', { tools, sleepImpl: noSleep });
  assert.equal(result.status, 'complete');
  assert.ok(result.metrics.retries >= 1, 'expected at least one retry');
});

test('circuit breaker benches a permanently failing tool, run still completes', async () => {
  const tools = stubTools({
    duckduckgoAnswer: async () => {
      const err = new Error('HTTP 503');
      err.retryable = true;
      throw err;
    },
  });
  const result = await runCrew('multi-agent reliability', { tools, sleepImpl: noSleep });
  assert.equal(result.status, 'complete');
  const tripped = result.trace.some(
    (e) => e.type === 'guardrail' && /circuit breaker/.test(e.action ?? '')
  );
  assert.ok(tripped, 'circuit breaker should trip');
  assert.ok(result.evidence.length > 0, 'wikipedia evidence still collected');
});

test('budget cap: tiny tool budget degrades gracefully, never hangs', async () => {
  const result = await runCrew('multi-agent reliability', {
    tools: stubTools(),
    sleepImpl: noSleep,
    budget: { maxToolCalls: 3 },
  });
  assert.ok(['complete', 'partial'].includes(result.status));
  assert.ok(result.metrics.guardrail_hits >= 1);
  assert.ok(result.brief.length > 0);
});

test('LLM failure falls back to deterministic mode', async () => {
  const brokenLlm = {
    enabled: true,
    calls: 0,
    tokens: 0,
    json: async () => { throw new Error('provider down'); },
  };
  const result = await runCrew('multi-agent reliability', {
    tools: stubTools(),
    llm: brokenLlm,
    sleepImpl: noSleep,
  });
  assert.equal(result.status, 'complete');
  assert.ok(result.trace.some((e) => e.type === 'fallback'));
});

test('verifier drops claims unsupported by cited evidence', () => {
  const evidence = [
    { id: 'S1', extract: 'Cats are small domesticated mammals known for independence.' },
  ];
  const findings = [
    { claim: 'Cats are small domesticated mammals.', cites: ['S1'] },
    { claim: 'Quantum computers factor large integers using Shor algorithm circuits.', cites: ['S1'] },
  ];
  const { kept, dropped } = verifyFindings(findings, evidence, { trace: new Trace() });
  assert.equal(kept.length, 1);
  assert.equal(dropped.length, 1);
  assert.ok(supportScore('Cats are mammals', evidence[0].extract) > 0.5);
});

test('schema validation rejects malformed agent output', () => {
  assert.throws(() => validatePlan({ subquestions: [] }));
  assert.throws(() => validatePlan({ subquestions: [{ question: '', queries: ['x'] }] }));
  assert.throws(() => validateFindings([{ claim: 'short', cites: ['S1'] }], new Set(['S1'])));
  assert.throws(
    () => validateFindings([{ claim: 'a sufficiently long claim here', cites: ['S99'] }], new Set(['S1']))
  );
});

test('concurrency cap is respected', async () => {
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 9 }, (_, i) => i);
  const out = await mapWithConcurrency(items, 3, async (i) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return i * 2;
  });
  assert.deepEqual(out, items.map((i) => i * 2));
  assert.ok(peak <= 3, `peak concurrency ${peak}`);
});
