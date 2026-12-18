// Structured execution trace. Every agent action, tool call, retry and
// guardrail decision is recorded as a typed event so a run can be inspected
// end-to-end (UI timeline, CLI log, and the run report in the final brief).

export class Trace {
  constructor(onEvent = null) {
    this.events = [];
    this.onEvent = onEvent;
    this.t0 = Date.now();
  }

  emit(agent, type, detail = {}) {
    const ev = {
      seq: this.events.length + 1,
      t_ms: Date.now() - this.t0,
      agent,
      type,
      ...detail,
    };
    this.events.push(ev);
    if (this.onEvent) {
      try { this.onEvent(ev); } catch { /* UI errors must not kill a run */ }
    }
    return ev;
  }

  count(type) {
    return this.events.filter((e) => e.type === type).length;
  }

  summary() {
    return {
      events: this.events.length,
      tool_calls: this.count('tool_call'),
      tool_errors: this.count('tool_error'),
      retries: this.count('retry'),
      guardrail_hits: this.count('guardrail'),
      wall_ms: Date.now() - this.t0,
    };
  }
}
