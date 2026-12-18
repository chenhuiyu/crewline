#!/usr/bin/env node
// Terminal runner: same pipeline as the web UI.
//   node cli.mjs "How do multi-agent systems handle failures?"
//   GEMINI_API_KEY=... node cli.mjs "..."        # optional LLM upgrade
//   OPENAI_API_KEY=... node cli.mjs "..."
import { runCrew } from './src/orchestrator.js';
import { LLMClient } from './src/llm.js';

const question = process.argv.slice(2).join(' ').trim();
if (!question) {
  console.error('Usage: node cli.mjs "your research question"');
  process.exit(2);
}

let llm = null;
if (process.env.GEMINI_API_KEY) {
  llm = new LLMClient({ provider: 'gemini', apiKey: process.env.GEMINI_API_KEY, model: process.env.CREWLINE_MODEL });
} else if (process.env.OPENAI_API_KEY) {
  llm = new LLMClient({
    provider: 'openai',
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.CREWLINE_MODEL,
    baseUrl: process.env.OPENAI_BASE_URL,
  });
}

const result = await runCrew(question, {
  llm,
  onEvent: (ev) => {
    const detail = ev.tool ?? ev.question ?? ev.error ?? ev.action ?? '';
    console.error(`[${(ev.t_ms / 1000).toFixed(1)}s] ${ev.agent} ${ev.type} ${detail}`.trimEnd());
  },
});

console.log('\n' + result.brief);
console.error(`\nStatus: ${result.status} · metrics: ${JSON.stringify(result.metrics)}`);
process.exit(result.status === 'failed' ? 1 : 0);
