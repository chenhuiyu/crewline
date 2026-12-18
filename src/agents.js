// The five agents. Each is a pure-ish function over the shared blackboard
// (run state) plus a context {tools, llm, trace, callTool}. Every agent
// output is schema-validated before it touches the blackboard; invalid
// output raises, and the orchestrator retries or falls back.
//
// Every agent has two paths:
//   - LLM path (if the user supplied a key): structured-JSON reasoning.
//   - Deterministic path (no key / LLM failure): extractive logic over the
//     same evidence, so a run always completes end-to-end.

// ---------- text utilities ----------

const STOP = new Set(
  ('a an the and or of to in on for with as by is are was were be been being ' +
    'it its this that these those from at into over under between about what ' +
    'which who whom how why when where can could should would do does did ' +
    'have has had not no yes if then than so such more most other some any ' +
    'each also their they them he she we you i').split(' ')
);

export function tokens(text) {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9\-']*/g) ?? []).filter(
    (t) => t.length > 2 && !STOP.has(t)
  );
}

export function sentences(text) {
  return (text.match(/[^.!?]+[.!?]+/g) ?? [text])
    .map((s) => s.trim())
    .filter((s) => s.length > 25);
}

// Fraction of the claim's content tokens that appear in the evidence text.
export function supportScore(claim, evidenceText) {
  const claimTokens = new Set(tokens(claim));
  if (claimTokens.size === 0) return 0;
  const evTokens = new Set(tokens(evidenceText));
  let hit = 0;
  for (const t of claimTokens) if (evTokens.has(t)) hit += 1;
  return hit / claimTokens.size;
}

// ---------- schema validation ----------

export function validatePlan(plan) {
  if (!plan || !Array.isArray(plan.subquestions)) throw new Error('plan.subquestions missing');
  if (plan.subquestions.length < 1 || plan.subquestions.length > 6) {
    throw new Error('plan must have 1-6 sub-questions');
  }
  for (const sq of plan.subquestions) {
    if (typeof sq.question !== 'string' || !sq.question.trim()) throw new Error('sub-question empty');
    if (!Array.isArray(sq.queries) || sq.queries.length === 0) throw new Error('queries missing');
    sq.queries = sq.queries.filter((q) => typeof q === 'string' && q.trim()).slice(0, 3);
    if (sq.queries.length === 0) throw new Error('queries empty after filtering');
  }
  return plan;
}

export function validateFindings(findings, evidenceIds) {
  if (!Array.isArray(findings) || findings.length === 0) throw new Error('no findings');
  for (const f of findings) {
    if (typeof f.claim !== 'string' || f.claim.trim().length < 15) throw new Error('finding claim too short');
    if (!Array.isArray(f.cites) || f.cites.length === 0) throw new Error('finding without citations');
    for (const c of f.cites) {
      if (!evidenceIds.has(c)) throw new Error(`finding cites unknown evidence ${c}`);
    }
  }
  return findings;
}

// ---------- Planner ----------

const FACETS = [
  { label: 'Overview & definition', suffix: '' },
  { label: 'How it works / key mechanisms', suffix: 'mechanisms architecture' },
  { label: 'Applications & real-world use', suffix: 'applications' },
  { label: 'Limitations, risks & open problems', suffix: 'limitations challenges' },
  { label: 'Recent developments', suffix: '2026 developments' },
];

const QUESTION_WORDS = new Set(
  'how what why when where which who whom whose are is was were do does did can could should would will'.split(' ')
);

// Reduce a natural-language question to search keywords. Long questions
// return nothing from instant-answer / title-search tools; keyword queries
// are what the tools actually answer.
export function topicKeywords(question, max = 6) {
  const seen = new Set();
  const out = [];
  for (const t of tokens(question)) {
    if (QUESTION_WORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out.join(' ') || question;
}

export async function planQuestion(question, ctx) {
  const { llm, trace } = ctx;
  if (llm?.enabled) {
    try {
      const out = await llm.json(
        'You are the Planner agent in a multi-agent research system. Decompose the user question ' +
          'into 3-5 focused sub-questions that together answer it. For each, give 1-2 web search ' +
          'queries. Reply ONLY with JSON: {"subquestions":[{"question":"...","queries":["..."]}]}',
        `Question: ${question}`
      );
      const plan = validatePlan(out);
      trace.emit('planner', 'plan', { mode: 'llm', subquestions: plan.subquestions.length });
      return plan;
    } catch (err) {
      trace.emit('planner', 'fallback', { reason: `LLM plan failed: ${err.message}` });
    }
  }
  // Deterministic decomposition: keyword core + facet queries.
  const core = question.replace(/\?+$/, '').trim();
  const keywords = topicKeywords(question);
  const subquestions = FACETS.map((f, i) => ({
    question: `${f.label}: ${core}`,
    // Overview scout searches the bare topic (cleanest encyclopedia hit);
    // facet scouts append their angle.
    queries: [
      i === 0
        ? keywords.split(' ').slice(0, 3).join(' ')
        : `${keywords} ${f.suffix}`,
    ],
  }));
  const plan = validatePlan({ subquestions });
  trace.emit('planner', 'plan', { mode: 'deterministic', subquestions: plan.subquestions.length });
  return plan;
}

// ---------- Scout ----------

// One Scout per sub-question. Runs its queries against both tools, dedupes
// evidence by URL, and returns evidence items (ids assigned by orchestrator).
export async function scoutSubquestion(sq, index, ctx) {
  const { trace, callTool } = ctx;
  const agent = `scout-${index + 1}`;
  trace.emit(agent, 'start', { question: sq.question });
  const found = new Map(); // url -> evidence

  for (const query of sq.queries) {
    // Tool 1: DuckDuckGo instant answers.
    try {
      const answers = await callTool(agent, 'duckduckgoAnswer', () => ctx.tools.duckduckgoAnswer(query));
      for (const a of answers) {
        if (a.extract && a.url && !found.has(a.url)) {
          found.set(a.url, { ...a, source: 'DuckDuckGo', query });
        }
      }
    } catch (err) {
      trace.emit(agent, 'tool_error', { tool: 'duckduckgoAnswer', error: err.message });
    }

    // Tool 2: Wikipedia search, then summaries for the top hits.
    try {
      const hits = await callTool(agent, 'wikipediaSearch', () =>
        ctx.tools.wikipediaSearch(query, { limit: 3 })
      );
      for (const hit of hits.slice(0, 3)) {
        try {
          const page = await callTool(agent, 'wikipediaSummary', () =>
            ctx.tools.wikipediaSummary(hit.title)
          );
          if (page.extract && !found.has(page.url)) {
            found.set(page.url, { ...page, source: 'Wikipedia', query });
          }
        } catch (err) {
          trace.emit(agent, 'tool_error', { tool: 'wikipediaSummary', error: err.message });
        }
      }
    } catch (err) {
      trace.emit(agent, 'tool_error', { tool: 'wikipediaSearch', error: err.message });
    }
  }

  const evidence = [...found.values()].slice(0, 6);
  trace.emit(agent, 'done', { evidence: evidence.length });
  return evidence;
}

// ---------- Analyst ----------

export async function analyse(question, plan, evidence, ctx) {
  const { llm, trace } = ctx;
  const ids = new Set(evidence.map((e) => e.id));
  if (evidence.length === 0) {
    // Degrade to a partial brief rather than failing the whole run.
    trace.emit('analyst', 'findings', { mode: 'none', count: 0 });
    return [];
  }
  if (llm?.enabled && evidence.length > 0) {
    try {
      const corpus = evidence
        .map((e) => `[${e.id}] ${e.title} (${e.source})\n${e.extract.slice(0, 900)}`)
        .join('\n\n');
      const out = await llm.json(
        'You are the Analyst agent. Using ONLY the numbered evidence, write 4-7 findings that ' +
          'answer the question. Every finding must cite the evidence ids it relies on. Do not ' +
          'invent facts. Reply ONLY with JSON: {"findings":[{"claim":"...","cites":["S1"]}]}',
        `Question: ${question}\n\nEvidence:\n${corpus}`
      );
      const findings = validateFindings(out.findings, ids);
      trace.emit('analyst', 'findings', { mode: 'llm', count: findings.length });
      return findings;
    } catch (err) {
      trace.emit('analyst', 'fallback', { reason: `LLM analysis failed: ${err.message}` });
    }
  }
  // Deterministic extractive analysis: for each sub-question, pick the
  // evidence sentences with the strongest topical overlap. A minimum score
  // keeps loosely-matched pages from polluting the brief, and identical
  // claims are deduplicated across sub-questions.
  const keywords = topicKeywords(question);
  const findings = [];
  const seenClaims = new Set();
  plan.subquestions.forEach((sq, i) => {
    const pool = evidence.filter(
      (e) => e.subquestion === i || (e.subquestions ?? []).includes(i)
    );
    const scored = [];
    // Score against facet label + topic keywords (a small term set), not
    // the full question text — otherwise every sentence scores near zero.
    const facetLabel = sq.question.split(':')[0];
    for (const ev of pool) {
      for (const s of sentences(ev.extract)) {
        scored.push({ s, ev, score: supportScore(`${facetLabel} ${keywords}`, s) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    let taken = 0;
    for (const { s, ev, score } of scored) {
      if (score < 0.12) continue;
      const key = s.toLowerCase().slice(0, 70);
      if (seenClaims.has(key)) continue;
      seenClaims.add(key);
      findings.push({ claim: s, cites: [ev.id], subquestion: i });
      taken += 1;
      if (taken >= 2) break;
    }
  });
  if (findings.length === 0) {
    trace.emit('analyst', 'findings', { mode: 'deterministic', count: 0 });
    return [];
  }
  const valid = validateFindings(findings.slice(0, 10), ids);
  trace.emit('analyst', 'findings', { mode: 'deterministic', count: valid.length });
  return valid;
}

// ---------- Verifier ----------

// Gate: every claim must be supported by its cited evidence. Returns
// {kept, dropped} — the orchestrator may run one Analyst repair round.
export function verifyFindings(findings, evidence, ctx, { threshold = 0.35 } = {}) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const kept = [];
  const dropped = [];
  for (const f of findings) {
    const citedText = f.cites.map((c) => byId.get(c)?.extract ?? '').join(' ');
    const score = supportScore(f.claim, citedText);
    const verdict = { ...f, support: Number(score.toFixed(2)) };
    if (score >= threshold) kept.push(verdict);
    else dropped.push(verdict);
  }
  ctx.trace.emit('verifier', 'verdict', { kept: kept.length, dropped: dropped.length, threshold });
  return { kept, dropped };
}

// ---------- Editor ----------

export function editBrief(question, plan, evidence, findings, metrics) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const lines = [];
  lines.push(`# Brief: ${question}`);
  lines.push('');
  lines.push('## Findings');
  if (findings.length === 0) {
    lines.push('_No verified findings — sources were unreachable or too thin. See run report._');
  }
  for (const f of findings) {
    const cites = f.cites.map((c) => `[${c}]`).join(' ');
    lines.push(`- ${f.claim} ${cites}`);
  }
  lines.push('');
  lines.push('## How the crew worked');
  plan.subquestions.forEach((sq, i) => {
    const n = evidence.filter(
      (e) => e.subquestion === i || (e.subquestions ?? []).includes(i)
    ).length;
    lines.push(`- Scout ${i + 1} — ${sq.question} (${n} sources)`);
  });
  lines.push('');
  lines.push('## Sources');
  for (const e of evidence) {
    lines.push(`- [${e.id}] ${e.title} — ${e.source}: ${e.url}`);
  }
  lines.push('');
  lines.push('## Run report');
  lines.push(
    `- Agents: planner, ${plan.subquestions.length} scouts (parallel), analyst, verifier, editor`
  );
  lines.push(
    `- Tool calls: ${metrics.tool_calls} · errors: ${metrics.tool_errors} · retries: ${metrics.retries} · guardrail hits: ${metrics.guardrail_hits}`
  );
  lines.push(`- Evidence collected: ${evidence.length} · findings verified: ${findings.length}`);
  lines.push(`- Wall time: ${(metrics.wall_ms / 1000).toFixed(1)}s`);
  if (metrics.llm_calls) {
    lines.push(`- LLM calls: ${metrics.llm_calls} · tokens: ${metrics.llm_tokens}`);
  } else {
    lines.push('- LLM: not used (deterministic mode — add a key for LLM planning/synthesis)');
  }
  return lines.join('\n');
}
