// Orchestrator: the state machine that coordinates the crew.
//
//   plan -> scout (parallel, capped) -> analyse -> verify
//        -> [repair once if claims dropped] -> edit
//
// Reliability machinery (the part judges can inspect in the trace):
// - Per-tool-call retry with exponential backoff + jitter (retryable errors)
// - Circuit breaker: a tool that keeps failing is skipped for the rest
//   of the run instead of burning the budget
// - Budgets: max tool calls and max wall time; hitting either degrades
//   gracefully to a partial brief instead of hanging
// - Schema validation on every agent handoff
// - Verifier gate with one Analyst repair round

import { Trace } from './trace.js';
import { defaultTools } from './tools.js';
import {
  planQuestion,
  scoutSubquestion,
  analyse,
  verifyFindings,
  editBrief,
} from './agents.js';

export const DEFAULT_BUDGET = {
  maxToolCalls: 40,
  maxWallMs: 90_000,
  maxRetries: 2,
  scoutConcurrency: 3,
  circuitBreakerThreshold: 3, // consecutive failures before a tool is benched
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runCrew(question, options = {}) {
  const {
    tools = defaultTools,
    llm = null,
    budget = {},
    onEvent = null,
    sleepImpl = sleep,
    random = Math.random,
  } = options;
  const limits = { ...DEFAULT_BUDGET, ...budget };
  const trace = new Trace(onEvent);
  const startedAt = Date.now();

  const state = {
    question,
    plan: null,
    evidence: [],
    findings: [],
    dropped: [],
    brief: '',
    status: 'running',
  };

  // --- guardrail state ---
  let toolCalls = 0;
  const toolFailures = new Map(); // tool -> consecutive failures
  const benched = new Set();

  const overBudget = () =>
    toolCalls >= limits.maxToolCalls || Date.now() - startedAt > limits.maxWallMs;

  // Wrapped tool invocation: budget check, circuit breaker, retry/backoff.
  async function callTool(agent, tool, fn) {
    if (benched.has(tool)) {
      trace.emit(agent, 'guardrail', { tool, action: 'circuit-open, skipped' });
      throw new Error(`${tool} circuit open`);
    }
    let lastErr;
    for (let attempt = 0; attempt <= limits.maxRetries; attempt += 1) {
      if (overBudget()) {
        trace.emit(agent, 'guardrail', { tool, action: 'budget exhausted' });
        throw new Error('run budget exhausted');
      }
      toolCalls += 1;
      trace.emit(agent, 'tool_call', { tool, attempt });
      try {
        const result = await fn();
        toolFailures.set(tool, 0);
        return result;
      } catch (err) {
        lastErr = err;
        const fails = (toolFailures.get(tool) ?? 0) + 1;
        toolFailures.set(tool, fails);
        if (fails >= limits.circuitBreakerThreshold && !benched.has(tool)) {
          benched.add(tool);
          trace.emit(agent, 'guardrail', { tool, action: `circuit breaker tripped after ${fails} failures` });
        }
        const retryable = err.retryable !== false;
        if (!retryable || attempt === limits.maxRetries) break;
        const backoff = Math.min(4000, 300 * 2 ** attempt) + random() * 200;
        trace.emit(agent, 'retry', { tool, attempt: attempt + 1, backoff_ms: Math.round(backoff), error: err.message });
        await sleepImpl(backoff);
      }
    }
    throw lastErr;
  }

  const ctx = { tools, llm, trace, callTool };

  try {
    // 1) Plan
    state.plan = await planQuestion(question, ctx);

    // 2) Scouts in parallel with a concurrency cap.
    const perScout = await mapWithConcurrency(
      state.plan.subquestions,
      limits.scoutConcurrency,
      (sq, i) => scoutSubquestion(sq, i, ctx).catch((err) => {
        trace.emit(`scout-${i + 1}`, 'failed', { error: err.message });
        return [];
      })
    );
    // Global dedup by URL: several scouts often surface the same page.
    const byUrl = new Map();
    perScout.forEach((items, i) => {
      for (const item of items) {
        const existing = byUrl.get(item.url);
        if (existing) {
          if (!existing.subquestions.includes(i)) existing.subquestions.push(i);
        } else {
          byUrl.set(item.url, { ...item, subquestion: i, subquestions: [i] });
        }
      }
    });
    let seq = 0;
    for (const item of byUrl.values()) {
      seq += 1;
      state.evidence.push({ id: `S${seq}`, ...item });
    }
    trace.emit('orchestrator', 'evidence', { total: state.evidence.length });

    // 3) Analyse -> 4) Verify -> optional single repair round.
    let findings = await analyse(question, state.plan, state.evidence, ctx);
    let { kept, dropped } = verifyFindings(findings, state.evidence, ctx);
    if (dropped.length > 0 && kept.length < 3 && !overBudget()) {
      trace.emit('orchestrator', 'repair', { dropped: dropped.length });
      const retry = await analyse(question, state.plan, state.evidence, ctx);
      const second = verifyFindings(retry, state.evidence, ctx);
      if (second.kept.length > kept.length) {
        kept = second.kept;
        dropped = second.dropped;
      }
    }
    state.findings = kept;
    state.dropped = dropped;

    // 5) Edit the brief.
    const metrics = {
      ...trace.summary(),
      llm_calls: llm?.calls ?? 0,
      llm_tokens: llm?.tokens ?? 0,
    };
    state.brief = editBrief(question, state.plan, state.evidence, state.findings, metrics);
    state.status = state.findings.length > 0 ? 'complete' : 'partial';
    trace.emit('orchestrator', 'done', { status: state.status });
  } catch (err) {
    state.status = 'failed';
    trace.emit('orchestrator', 'failed', { error: err.message });
    state.error = err.message;
    // Still hand back whatever partial state exists.
    if (!state.brief) {
      state.brief =
        `# Brief: ${question}\n\n_Run failed partway: ${err.message}. ` +
        `Evidence collected before failure: ${state.evidence.length} sources._`;
    }
  }

  return { ...state, trace: trace.events, metrics: trace.summary() };
}

// Promise pool with a hard concurrency cap, preserving input order.
export async function mapWithConcurrency(items, cap, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(cap, items.length) }, worker));
  return results;
}
