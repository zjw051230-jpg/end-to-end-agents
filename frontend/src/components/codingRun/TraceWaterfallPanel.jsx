import React, { useMemo } from "react";

const numberFormat = new Intl.NumberFormat();

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function phaseName(value) {
  return value === "explore" ? "explore" : "coding";
}

function phaseLabel(value) {
  return ({ explore: "探索", plan: "计划审批", coding: "编码", repair: "修复", verify: "验证", verification: "验证", delivery: "交付", done: "交付", followup: "追问" })[value] || "编码";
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
  const recordedSpans = Array.isArray(run?.trace?.spans) ? run.trace.spans : [];
  const timeline = run?.isDemo && recordedSpans.length > 0 ? [] : (Array.isArray(run?.timeline) ? run.timeline : []);
  return [
    ...[...models, ...recordedSpans].map((span, index) => ({
      ...span,
      kind: run?.isDemo && span.kind ? span.kind : "model",
      phase: run?.isDemo && span.kind ? (span.phase || span.stage || "coding") : phaseName(span.phase),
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

  if (number(usage.turns) === 0 && records.length === 0) {
    return <section className="trace-panel" aria-label="运行耗时与用量"><p className="trace-empty">本次运行尚未发起模型调用</p></section>;
  }

  return (
    <section className="trace-panel" aria-label="运行耗时与用量">
      <section className="trace-summary" aria-labelledby="trace-summary-title">
        <div className="trace-section-heading">
          <h2 id="trace-summary-title">运行用量</h2>
        </div>
        <dl className="trace-metrics-grid">
          <Metric label="KV-Cache 命中率" value={`${numberFormat.format(cacheHitPct)}%`} detail={`${numberFormat.format(cachedTokens)} / ${numberFormat.format(promptTokens)} tokens`} />
          <Metric label="总 Token" value={numberFormat.format(number(usage.totalTokens))} detail={`${numberFormat.format(number(usage.reasoningTokens))} 推理 Token`} />
          <Metric label="总耗时" value={`${numberFormat.format(number(run?.isDemo ? (usage.latencyMs ?? run?.trace?.totalDurationMs) : usage.latencyMs))} ms`} detail={`${numberFormat.format(number(run?.repairRounds))} 轮修复`} />
          <Metric label="探索 / 编码" value={`${numberFormat.format(number(explore.turns))} / ${numberFormat.format(number(coding.turns))} 轮`} detail={`${numberFormat.format(number(explore.totalTokens))} / ${numberFormat.format(number(coding.totalTokens))} tokens · ${numberFormat.format(number(explore.latencyMs))} / ${numberFormat.format(number(coding.latencyMs))} ms`} />
        </dl>
        <p className="trace-compaction-note">上下文压缩 {numberFormat.format(number(usage.compactedObservations))} 次 · 节省 {numberFormat.format(number(usage.compactionSavedChars))} 字符</p>
      </section>

      <section className="trace-waterfall" aria-labelledby="trace-waterfall-title">
        <div className="trace-section-heading">
          <h2 id="trace-waterfall-title">调用耗时瀑布图</h2>
          {records.length > 0 && <span className="trace-span-count">{numberFormat.format(records.length)} 次调用</span>}
        </div>
        {records.length ? (
          <div className="trace-waterfall-list">
            {records.map((record, index) => {
              const width = longestDuration > 0 ? Math.max(4, (record.durationMs / longestDuration) * 100) : 4;
              const kindLabel = ({ model: "模型", tool: "工具", gate: "审批", verification: "验证", verify: "验证", delivery: "交付" })[record.kind] || "工具";
              return (
                <div className="trace-span-row" key={`${record.seq ?? record.timestamp ?? "span"}-${index}`}>
                  <div className="trace-span-description">
                    <span className={`trace-kind-badge trace-kind-badge--${record.kind}`}>{kindLabel}</span>
                    <span className="trace-phase">{phaseLabel(record.phase)}</span>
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
          <p className="trace-empty">运行产生调用后将在此展示耗时瀑布图</p>
        )}
      </section>
    </section>
  );
}

export { TraceWaterfallPanel, spanRecords };
