import React, { useMemo } from "react";

const numberFormat = new Intl.NumberFormat();

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function phaseName(value) {
  return value === "explore" ? "explore" : "coding";
}

function timestampValue(value) {
  const parsed = typeof value === "number" ? value : Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function isVerifyEntry(entry) {
  const kind = String(entry?.kind || "").toLowerCase();
  const name = String(entry?.tool || entry?.name || entry?.label || "").toLowerCase();
  return kind === "verify" || kind === "verification" || /verif|test/.test(name);
}

function spanRecords(run) {
  const models = Array.isArray(run?.spans) ? run.spans : [];
  const timeline = Array.isArray(run?.timeline) ? run.timeline : [];
  return [
    ...models.map((span, index) => ({
      ...span,
      kind: "model",
      phase: phaseName(span.phase),
      seq: Number.isFinite(Number(span.seq)) ? Number(span.seq) : null,
      timestamp: span.timestamp,
      startOffsetMs: Number.isFinite(Number(span.startOffsetMs)) ? Number(span.startOffsetMs) : timestampValue(span.timestamp),
      durationMs: number(span.latencyMs ?? span.durationMs),
      label: span.label || span.name || "Model turn",
      sourceIndex: index,
    })),
    ...timeline.map((entry, index) => ({
      ...entry,
      kind: isVerifyEntry(entry) ? "verify" : "tool",
      phase: phaseName(entry.phase),
      seq: Number.isFinite(Number(entry.seq ?? entry.startedSeq)) ? Number(entry.seq ?? entry.startedSeq) : null,
      timestamp: entry.startedAt || entry.timestamp,
      startOffsetMs: Number.isFinite(Number(entry.startOffsetMs)) ? Number(entry.startOffsetMs) : timestampValue(entry.startedAt || entry.timestamp),
      durationMs: number(entry.durationMs),
      label: entry.summary || entry.tool || entry.label || "Tool call",
      sourceIndex: models.length + index,
    })),
  ].sort((left, right) => {
    const offsetDifference = left.startOffsetMs - right.startOffsetMs;
    if (offsetDifference) return offsetDifference;
    if (left.seq !== null && right.seq !== null) return left.seq - right.seq;
    return left.sourceIndex - right.sourceIndex;
  });
}

function Metric({ label, value, detail }) {
  return (
    <div className="trace-metric">
      <dt>{label}</dt>
      <dd>{value}</dd>
      {detail && <small>{detail}</small>}
    </div>
  );
}

function TraceWaterfallPanel({ run }) {
  const usage = run?.usage || {};
  const phases = usage.byPhase || {};
  const explore = phases.explore || {};
  const coding = phases.coding || {};
  const promptTokens = number(usage.promptTokens);
  const cachedTokens = number(usage.cachedTokens);
  const cacheHitPct = Number.isFinite(Number(usage.cacheHitPct))
    ? Number(usage.cacheHitPct)
    : (promptTokens > 0 ? (cachedTokens / promptTokens) * 100 : 0);
  const records = useMemo(() => spanRecords(run), [run]);
  const longestDuration = Math.max(0, ...records.map((record) => record.durationMs));

  return (
    <section className="trace-panel" aria-label="Trace and cost analytics">
      <section className="trace-summary" aria-labelledby="trace-summary-title">
        <div className="trace-section-heading">
          <div>
            <p className="pane-kicker">Run economics</p>
            <h2 id="trace-summary-title">Cost &amp; Context Efficiency Summary</h2>
          </div>
        </div>
        <dl className="trace-metrics-grid">
          <Metric label="KV-Cache hit" value={`${numberFormat.format(cacheHitPct)}%`} detail={`${numberFormat.format(cachedTokens)} / ${numberFormat.format(promptTokens)} cached prompt tokens`} />
          <Metric label="Explore" value={`${numberFormat.format(number(explore.turns))} turns`} detail={`${numberFormat.format(number(explore.totalTokens))} tokens · ${numberFormat.format(number(explore.latencyMs))} ms`} />
          <Metric label="Coding" value={`${numberFormat.format(number(coding.turns))} turns`} detail={`${numberFormat.format(number(coding.totalTokens))} tokens · ${numberFormat.format(number(coding.latencyMs))} ms`} />
          <Metric label="Observation compaction" value={`${numberFormat.format(number(usage.compactedObservations))} compacted`} detail={`${numberFormat.format(number(usage.compactionSavedChars))} chars saved`} />
          <Metric label="Total tokens" value={numberFormat.format(number(usage.totalTokens))} />
          <Metric label="Reasoning tokens" value={numberFormat.format(number(usage.reasoningTokens))} />
          <Metric label="Repair rounds" value={numberFormat.format(number(run?.repairRounds))} />
          <Metric label="Latency" value={`${numberFormat.format(number(usage.latencyMs))} ms`} />
        </dl>
      </section>

      <section className="trace-waterfall" aria-labelledby="trace-waterfall-title">
        <div className="trace-section-heading">
          <div>
            <p className="pane-kicker">Execution trace</p>
            <h2 id="trace-waterfall-title">Execution Span Waterfall</h2>
          </div>
          {records.length > 0 && <span className="trace-span-count">{numberFormat.format(records.length)} spans</span>}
        </div>
        {records.length ? (
          <div className="trace-waterfall-list">
            {records.map((record, index) => {
              const width = longestDuration > 0 ? Math.max(4, (record.durationMs / longestDuration) * 100) : 4;
              const kindLabel = record.kind === "model" ? "Model" : record.kind === "verify" ? "Verify" : "Tool";
              return (
                <div className="trace-span-row" key={`${record.seq ?? record.timestamp ?? "span"}-${index}`}>
                  <div className="trace-span-description">
                    <span className={`trace-kind-badge trace-kind-badge--${record.kind}`}>{kindLabel}</span>
                    <span className="trace-phase">{record.phase}</span>
                    <strong title={record.label}>{record.label}</strong>
                  </div>
                  <div className="trace-span-bar-area" aria-label={`${kindLabel} duration ${numberFormat.format(record.durationMs)} milliseconds`}>
                    <span className={`trace-span-bar trace-span-bar--${record.kind}`} style={{ width: `${width}%` }} />
                  </div>
                  <div className="trace-span-value">
                    <strong>{numberFormat.format(number(record.durationMs))} ms</strong>
                    {record.kind === "model" && <span>{numberFormat.format(number(record.totalTokens))} tokens</span>}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="trace-empty">Execution spans will appear as the run progresses.</p>
        )}
      </section>
    </section>
  );
}

export { TraceWaterfallPanel, spanRecords };
