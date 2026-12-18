// UI wiring: runs the crew, renders agent cards + live trace + final brief.
import { runCrew } from './orchestrator.js';
import { LLMClient } from './llm.js';

const $ = (id) => document.getElementById(id);
const questionEl = $('question');
const runBtn = $('run');
const crewEl = $('crew');
const traceEl = $('trace');
const traceEmptyEl = $('trace-empty');
const briefEl = $('brief');
const metricsEl = $('metrics');

const CREW = [
  { id: 'planner', role: 'Planner', desc: 'Decomposes the question' },
  { id: 'scouts', role: 'Scouts ×N', desc: 'Parallel web research' },
  { id: 'analyst', role: 'Analyst', desc: 'Drafts cited findings' },
  { id: 'verifier', role: 'Verifier', desc: 'Checks every claim' },
  { id: 'editor', role: 'Editor', desc: 'Writes the brief' },
];

function renderCrew() {
  crewEl.innerHTML = CREW.map(
    (a) => `<div class="agent-card" id="card-${a.id}">
      <div class="role">${a.role}</div>
      <div class="desc">${a.desc}</div>
      <div class="state">idle</div>
    </div>`
  ).join('');
}

function setCard(id, state, label) {
  const card = $(`card-${id}`);
  if (!card) return;
  card.className = `agent-card ${state}`;
  card.querySelector('.state').textContent = label ?? state;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Minimal, safe markdown rendering for the Editor's brief (headings, lists,
// links, bold). HTML is escaped first; only our own tags are introduced.
function renderBrief(md, evidence) {
  const urlById = new Map(evidence.map((e) => [e.id, e.url]));
  const lines = md.split('\n');
  let html = '';
  let inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('- ')) {
      if (!inList) { html += '<ul>'; inList = true; }
      let item = escapeHtml(line.slice(2));
      item = item.replace(/\[([A-Z]\d+)\]/g, (m, id) => {
        const url = urlById.get(id);
        return url
          ? `<a class="cite" href="${escapeHtml(url)}" target="_blank" rel="noopener">[${id}]</a>`
          : m;
      });
      item = item.replace(/(https?:\/\/[^\s)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
      html += `<li>${item}</li>`;
      continue;
    }
    if (inList) { html += '</ul>'; inList = false; }
    if (line.startsWith('# ')) html += `<h1>${escapeHtml(line.slice(2))}</h1>`;
    else if (line.startsWith('## ')) html += `<h2>${escapeHtml(line.slice(3))}</h2>`;
    else if (line) html += `<p>${escapeHtml(line).replace(/_(.+?)_/g, '<em>$1</em>')}</p>`;
  }
  if (inList) html += '</ul>';
  return html;
}

function describeEvent(ev) {
  const d = ev;
  switch (ev.type) {
    case 'plan': return `planned ${d.subquestions} sub-questions (${d.mode})`;
    case 'start': return `researching: ${d.question}`;
    case 'tool_call': return `→ ${d.tool}${d.attempt ? ` (retry ${d.attempt})` : ''}`;
    case 'tool_error': return `✗ ${d.tool}: ${d.error}`;
    case 'retry': return `retrying ${d.tool} in ${d.backoff_ms}ms (${d.error})`;
    case 'guardrail': return `⚠ ${d.tool}: ${d.action}`;
    case 'fallback': return `fallback: ${d.reason}`;
    case 'done': return d.evidence !== undefined ? `collected ${d.evidence} sources` : `run ${d.status}`;
    case 'failed': return `failed: ${d.error}`;
    case 'evidence': return `${d.total} evidence items on the blackboard`;
    case 'findings': return `drafted ${d.count} findings (${d.mode})`;
    case 'verdict': return `kept ${d.kept}, dropped ${d.dropped} unsupported`;
    case 'repair': return `repair round: ${d.dropped} claims dropped, re-analysing`;
    default: return ev.type;
  }
}

function onEvent(ev) {
  traceEmptyEl.hidden = true;
  const li = document.createElement('li');
  if (ev.type === 'retry' || ev.type === 'guardrail' || ev.type === 'fallback') li.className = 'warn';
  if (ev.type === 'tool_error' || ev.type === 'failed') li.className = 'bad';
  li.innerHTML =
    `<span class="t">${(ev.t_ms / 1000).toFixed(1)}s</span>` +
    `<span class="who">${escapeHtml(ev.agent)}</span>` +
    `<span class="what">${escapeHtml(describeEvent(ev))}</span>`;
  traceEl.appendChild(li);
  traceEl.scrollTop = traceEl.scrollHeight;

  // Agent card state machine.
  if (ev.agent === 'planner') {
    if (ev.type === 'plan' || ev.type === 'fallback') setCard('planner', 'done');
  } else if (ev.agent.startsWith('scout-')) {
    if (ev.type === 'start') setCard('scouts', 'active', 'researching');
    if (ev.type === 'done') setCard('scouts', 'done');
    if (ev.type === 'failed') setCard('scouts', 'failed');
  } else if (ev.agent === 'analyst') {
    if (ev.type === 'findings') setCard('analyst', 'done');
    if (ev.type === 'fallback') setCard('analyst', 'active', 'fallback');
  } else if (ev.agent === 'verifier') {
    if (ev.type === 'verdict') setCard('verifier', 'done');
  } else if (ev.agent === 'orchestrator' && ev.type === 'done') {
    setCard('editor', 'done');
  }
}

function loadKey() {
  $('provider').value = localStorage.getItem('crewline.provider') ?? 'gemini';
  $('apikey').value = localStorage.getItem('crewline.apikey') ?? '';
  $('model').value = localStorage.getItem('crewline.model') ?? '';
}
function saveKey() {
  localStorage.setItem('crewline.provider', $('provider').value);
  localStorage.setItem('crewline.apikey', $('apikey').value.trim());
  localStorage.setItem('crewline.model', $('model').value.trim());
}

async function run() {
  const question = questionEl.value.trim();
  if (!question) return;
  saveKey();
  runBtn.disabled = true;
  runBtn.textContent = 'Crew working…';
  renderCrew();
  traceEl.innerHTML = '';
  traceEmptyEl.hidden = false;
  metricsEl.hidden = true;
  briefEl.innerHTML = '<p class="hint">Agents are working — watch the trace.</p>';
  setCard('planner', 'active', 'planning');

  const apiKey = $('apikey').value.trim();
  const llm = apiKey
    ? new LLMClient({
        provider: $('provider').value,
        apiKey,
        model: $('model').value.trim(),
      })
    : null;

  try {
    const result = await runCrew(question, { llm, onEvent });
    briefEl.innerHTML = renderBrief(result.brief, result.evidence);
    const m = result.metrics;
    metricsEl.innerHTML = [
      `${result.evidence.length} sources`,
      `${result.findings.length} verified findings`,
      `${m.tool_calls} tool calls`,
      `${m.retries} retries`,
      `${(m.wall_ms / 1000).toFixed(1)}s wall time`,
      llm ? `LLM: ${llm.calls} calls` : 'deterministic mode',
    ].map((s) => `<span class="metric">${escapeHtml(s)}</span>`).join('');
    metricsEl.hidden = false;
    if (result.status !== 'complete') {
      setCard('editor', result.status === 'failed' ? 'failed' : 'done', result.status);
    }
  } catch (err) {
    briefEl.innerHTML = `<p class="hint">Run failed: ${escapeHtml(err.message)}</p>`;
  } finally {
    runBtn.disabled = false;
    runBtn.textContent = 'Run crew';
  }
}

runBtn.addEventListener('click', run);
questionEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    questionEl.value = chip.dataset.q;
    run();
  });
});

renderCrew();
loadKey();
