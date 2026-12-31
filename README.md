# Crewline — Multi-Agent Research & Briefing System

[![License](https://img.shields.io/github/license/chenhuiyu/crewline)](LICENSE) [![Last commit](https://img.shields.io/github/last-commit/chenhuiyu/crewline)](https://github.com/chenhuiyu/crewline/commits) [![Stars](https://img.shields.io/github/stars/chenhuiyu/crewline?style=flat)](https://github.com/chenhuiyu/crewline/stargazers)

**Live demo:** https://chenhuiyu.github.io/crewline/ · **Runs with zero setup** — no account, no API key required.

**Can you trace a sentence in a research brief back to its source?** Crewline records planning, parallel searches, analysis, verification and editing. The [hosted demo](https://chenhuiyu.github.io/crewline/) uses template planning and extractive analysis by default. The optional model-backed mode changes how questions and findings are written.

Try a question with a date, such as “When did the first crewed Moon landing occur?” Compare the cited date with the event it describes. Launch, landing and return are different events, even when a source mentions all three.

Five roles appear in the trace.

| Agent | Role |
|---|---|
| **Planner** | Decomposes the question into 3–5 sub-questions with search queries |
| **Scouts ×N** | Run in parallel (concurrency-capped), calling live web tools |
| **Analyst** | Drafts findings that must cite numbered evidence |
| **Verifier** | Checks every claim against its cited sources; drops unsupported ones |
| **Editor** | Assembles the brief with sources and a run report |

Every step — agent handoffs, tool calls, retries, guardrail decisions — is recorded in a structured **execution trace** you can watch live in the UI or read in the terminal.

![Crewline   /   Where the citations come from](docs/workflow-overview.svg)

## Inspect a brief

[Open the demo](https://chenhuiyu.github.io/crewline/) or [run locally](#run-it). Pick one claim and follow its citation back to the source excerpt. Then open the execution trace and compare the draft with what survived verification. A useful check is whether a missing source is disclosed in the final report.

[Execution modes](#two-modes) · [Failure handling](#failure-handling-explicitly) · [Dependencies and disclosure](#disclosure)

## Why this design

Most "multi-agent" demos are a single prompt with extra steps. Crewline is built around the parts that make agent systems fail in production:

- **Fault tolerance.** Per-call timeouts, retry with exponential backoff + jitter, and a **circuit breaker** that benches a tool after repeated failures instead of burning the budget.
- **Budgets & guardrails.** Hard caps on tool calls and wall time; a host **allowlist** for tool traffic; hitting a limit degrades to a partial brief instead of hanging.
- **Schema-validated handoffs.** Every agent output is validated before it touches the shared blackboard; malformed LLM JSON triggers fallback, not a crash.
- **Verification gate.** The Analyst cannot publish uncited claims. The Verifier scores each claim against its cited evidence and drops unsupported ones, with one Analyst repair round.
- **Graceful degradation everywhere.** No LLM key? Deterministic extractive mode completes end-to-end. LLM provider down? Same fallback. A scout fails? The crew continues with the remaining evidence.

## Two modes

1. **Key-free (default).** Template planning, live tools (Wikipedia full-text search + summaries, DuckDuckGo Instant Answers), extractive analysis, claim verification. This is what the live demo runs out of the box.
2. **Bring-your-own-key.** Paste a Google Gemini or OpenAI-compatible key in the UI (stored only in your browser; calls go directly to the provider) and the Planner + Analyst upgrade to LLM reasoning with strict JSON outputs. The Verifier gate still applies.

## Architecture

```
question
   │
   ▼
┌─────────┐   plan (schema-validated)   ┌──────────────────────────────┐
│ Planner │ ───────────────────────────▶ │  Orchestrator (state machine) │
└─────────┘                              │  budgets · retries · breaker  │
                                         └──────┬───────────────────────┘
                       parallel, cap=3          │
              ┌────────┬────────┬────────┬──────┴─┐
              ▼        ▼        ▼        ▼        ▼
           Scout-1  Scout-2  Scout-3  Scout-4  Scout-5
              │  tools: Wikipedia search/summary, DuckDuckGo
              └────────┴───┬────┴────────┴────────┘
                           ▼  evidence (deduped by URL, [S1]..[Sn])
                      ┌─────────┐   findings (must cite)
                      │ Analyst │ ───────────────┐
                      └─────────┘                ▼
                                           ┌──────────┐  drop/repair
                                           │ Verifier │ ───────────┐
                                           └────┬─────┘            │
                                                ▼ verified         │
                                           ┌────────┐              │
                                           │ Editor │ ◀────────────┘
                                           └────────┘
                                                ▼
                                     brief + sources + run report
```

Source layout (vanilla JS ES modules, no build step — the same code runs in the browser and in Node):

- `src/orchestrator.js` — state machine, concurrency pool, retry/backoff, circuit breaker, budgets, repair loop
- `src/agents.js` — the five agents, schema validation, deterministic fallbacks
- `src/tools.js` — tool layer (Wikipedia, DuckDuckGo), allowlist, typed errors
- `src/llm.js` — optional BYO-key LLM client (Gemini / OpenAI-compatible), tolerant JSON parsing
- `src/trace.js` — structured execution trace
- `src/app.js`, `index.html`, `styles.css` — web UI
- `cli.mjs` — terminal runner
- `tests/orchestrator.test.mjs` — test suite (stub tools, no network)

## Run it

**Web:** open the [live demo](https://chenhuiyu.github.io/crewline/), or serve the folder statically:

```bash
python3 -m http.server 8000   # then http://localhost:8000
```

**CLI:**

```bash
node cli.mjs "How are multi-agent AI systems used in enterprise operations?"
GEMINI_API_KEY=... node cli.mjs "your question"     # optional LLM upgrade
OPENAI_API_KEY=... node cli.mjs "your question"
```

**Tests:**

```bash
npm test
```

The suite covers the happy path, flaky-tool retry recovery, circuit-breaker behavior, budget exhaustion, LLM-failure fallback, verifier claim-dropping, schema rejection, and the concurrency cap.

## Failure handling, explicitly

| Failure | Behavior |
|---|---|
| Tool returns 429/5xx or times out | Retry ≤2 with exponential backoff + jitter |
| Tool keeps failing | Circuit breaker benches it for the rest of the run; other tools continue |
| Tool host not allowlisted | Rejected before any request is made |
| Budget exhausted (calls or wall time) | Scouts stop; crew edits a partial brief from collected evidence |
| LLM returns malformed JSON / provider down | Deterministic fallback for that agent; run continues |
| Analyst claim unsupported by citations | Verifier drops it; one repair round if too few survive |
| Zero evidence collected | Partial brief explaining the failure, with the trace intact |

## Disclosure

Built during the Zyrelyx Global AI Hackathon window (Dec 2026). Third-party components: Wikipedia REST/search APIs and the DuckDuckGo Instant Answer API (public, key-free); optional user-supplied LLM access via Google Gemini or OpenAI-compatible endpoints. No other external code; the orchestration, agents, UI and tests are original to this repo. Evidence text in briefs is quoted from the cited sources with links.

## License

MIT — see [LICENSE](LICENSE).

---

[Project map · 项目地图](https://github.com/chenhuiyu/chenhuiyu.github.io#项目地图--project-map) · [Build an agent](https://github.com/chenhuiyu/agent-engineering-from-scratch) · [Physics problems](https://github.com/chenhuiyu/ple-triad-harness)
