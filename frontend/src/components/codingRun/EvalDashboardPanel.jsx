import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchEvalReports, fetchEvalTasks } from "../../lib/apiClient";

const numberFormat = new Intl.NumberFormat();

function numeric(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function count(value) {
  return numberFormat.format(numeric(value));
}

function reportFilename(report, index) {
  const direct = report?.fileName || report?.filename;
  const path = report?.outFile || report?.path;
  if (direct) return String(direct).split(/[\\/]/).pop();
  if (path) return String(path).split(/[\\/]/).pop();
  if (report?.name) return String(report.name);
  const stamp = String(report?.finishedAt || report?.createdAt || report?.startedAt || "").replace(/[^0-9]/g, "").slice(0, 14);
  return stamp ? `eval-report-${stamp}.json` : `eval-report-${index + 1}.json`;
}

function reportIdentity(report, index) {
  const direct = report?.fileName || report?.filename || report?.outFile || report?.path || report?.id;
  return direct ? String(direct) : reportFilename(report, index);
}

function reportMode(report) {
  return report?.mode === "live" || report?.mode === "scripted" ? report.mode : "unavailable";
}

function reportTimestamp(report) {
  const value = report?.finishedAt || report?.createdAt || report?.startedAt;
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function rate(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${numberFormat.format(Math.round(parsed * 1000) / 10)}%` : "—";
}

function ratioValue(value) {
  if (typeof value === "number") return value;
  return value?.ratio;
}

function availableArms(report) {
  const arms = [];
  const add = (value) => {
    const arm = typeof value === "string" ? value : value?.arm || value?.id || value?.name;
    if (arm && !arms.includes(String(arm))) arms.push(String(arm));
  };
  (Array.isArray(report?.arms) ? report.arms : []).forEach(add);
  Object.keys(report?.byArm || {}).forEach(add);
  (Array.isArray(report?.comparison) ? report.comparison : []).forEach(add);
  (Array.isArray(report?.matrix) ? report.matrix : []).forEach((row) => Object.keys(row?.arms || {}).forEach(add));
  return arms;
}

function resultRows(report, arm) {
  if (report?.runner === "ablationRunner" && arm) {
    const armResults = report?.byArm?.[arm]?.results;
    if (Array.isArray(armResults)) return armResults;
    return (Array.isArray(report?.results) ? report.results : []).filter((result) => (result.arm || result.variant || result.strategy) === arm);
  }
  return Array.isArray(report?.results) ? report.results : [];
}

function cellResults(cell) {
  if (!cell) return [];
  if (Array.isArray(cell)) return cell.flatMap(cellResults);
  if (Array.isArray(cell.trials)) return cell.trials.flatMap(cellResults);
  if (Array.isArray(cell.results)) return cell.results.flatMap(cellResults);
  if (Array.isArray(cell.trialResults)) return cell.trialResults.flatMap(cellResults);
  return [cell];
}

function resultForTask(report, taskId, resultMap, arm) {
  const direct = resultMap.get(taskId) || [];
  const matrixRow = Array.isArray(report?.matrix)
    ? report.matrix.find((row) => (row.taskId || row.id) === taskId)
    : null;
  const cell = matrixRow?.arms?.[arm];
  const matrixResults = cellResults(cell);
  if (matrixResults.length > 1) return matrixResults;
  if (direct.length) return direct;
  return matrixResults;
}

function outcomeStatus(result) {
  if (!result || (Array.isArray(result) && !result.length)) return "Not run";
  if (Array.isArray(result)) {
    const passed = result.filter((item) => outcomeStatus(item) === "PASS").length;
    if (passed === result.length) return "PASS";
    if (passed > 0) return `FAIL (${passed}/${result.length})`;
    return "FAIL";
  }
  if (result._trialCount && result._passCount > 0 && result._passCount < result._trialCount) {
    return `FAIL (${result._passCount}/${result._trialCount})`;
  }
  const publicPassed = result.publicPassed ?? result.publicRegression?.passed ?? result.publicVerification?.passed ?? result.regressionPassed;
  const accepted = result.accepted ?? result.hiddenPassed ?? result.hiddenAcceptance?.passed;
  if (result.passed === true || (result.verified === true && accepted === true && publicPassed === true)) return "PASS";
  return "FAIL";
}

function aggregateResults(results) {
  if (!results?.length) return null;
  if (results.length === 1) return results[0];
  const booleans = (getValue) => {
    const values = results.map(getValue).filter((value) => typeof value === "boolean");
    if (!values.length) return undefined;
    return values.every(Boolean);
  };
  const passedCount = results.filter((item) => outcomeStatus(item) === "PASS").length;
  const first = results[0];
  const publicPassed = booleans((item) => item.publicPassed ?? item.publicRegression?.passed ?? item.publicVerification?.passed ?? item.regressionPassed);
  const hiddenPassed = booleans((item) => item.hiddenPassed ?? item.hiddenAcceptance?.passed ?? item.accepted);
  const tokens = results.reduce((total, item) => total + numeric(item?.tokens ?? item?.usage?.totalTokens ?? item?.totalTokens), 0);
  const durationMs = results.reduce((total, item) => total + numeric(item?.durationMs ?? item?.latencyMs), 0);
  const turns = results.reduce((total, item) => total + numeric(item?.turns ?? item?.usage?.turns), 0);
  const toolCalls = results.reduce((total, item) => total + numeric(item?.toolCalls ?? item?.usage?.toolCalls), 0);
  return {
    ...first,
    passed: passedCount === results.length,
    publicPassed,
    hiddenPassed,
    accepted: hiddenPassed,
    turns,
    toolCalls,
    tokens,
    totalTokens: tokens,
    durationMs,
    usage: undefined,
    _passCount: passedCount,
    _trialCount: results.length,
  };
}

function resultCount(result, key, fallbackKey) {
  return result?.[key] ?? result?.usage?.[fallbackKey] ?? 0;
}

function ReportIdentity({ report, index }) {
  if (!report) return <p className="eval-empty">No saved evaluation reports are available.</p>;
  return (
    <dl className="eval-report-meta">
      <div><dt>Report</dt><dd title={reportFilename(report, index)}>{reportFilename(report, index)}</dd></div>
      <div><dt>Mode</dt><dd><span className={`eval-mode-badge eval-mode-badge--${reportMode(report)}`}>mode: {reportMode(report)}</span></dd></div>
      <div><dt>Model</dt><dd>{report.model || report.metrics?.model || "—"}</dd></div>
      <div><dt>Timestamp</dt><dd>{reportTimestamp(report)}</dd></div>
    </dl>
  );
}

function AblationComparison({ comparison }) {
  return (
    <section className="eval-section" aria-labelledby="eval-ablation-title">
      <div className="eval-section-heading"><h3 id="eval-ablation-title">3-arm ablation comparison</h3></div>
      <div className="eval-table-scroll" role="region" aria-label="Ablation comparison table" tabIndex="0">
        <table className="eval-table eval-ablation-table">
          <thead><tr>
            <th scope="col">Arm</th><th scope="col">Pass@1</th><th scope="col">pass^k</th>
            <th scope="col">First-patch</th><th scope="col">Repair rate</th><th scope="col">Median / P95</th>
            <th scope="col">Tokens / success</th><th scope="col">Avg tools</th>
          </tr></thead>
          <tbody>
            {comparison.map((entry) => {
              const metrics = entry?.metrics || {};
              const taskCount = numeric(metrics.taskCount);
              const repairRate = taskCount > 0 ? numeric(metrics.repairTriggeredCount) / taskCount : 0;
              return (
                <tr key={entry.arm}>
                  <th scope="row">{entry.arm}</th>
                  <td>{rate(ratioValue(metrics.passAt1))}</td>
                  <td>{rate(ratioValue(metrics.passPowK))}</td>
                  <td>{rate(metrics.firstPatchPassRate)}</td>
                  <td>{rate(repairRate)}</td>
                  <td>{count(metrics.medianLatencyMs)} / {count(metrics.p95LatencyMs)} ms</td>
                  <td>{count(metrics.tokensPerSuccess)}</td>
                  <td>{count(metrics.avgToolCalls)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SuiteSummary({ report }) {
  const metrics = report.metrics || {};
  return (
    <section className="eval-section" aria-labelledby="eval-suite-title">
      <div className="eval-section-heading"><h3 id="eval-suite-title">Suite summary</h3></div>
      <dl className="eval-suite-strip">
        <div><dt>Mode</dt><dd><span className={`eval-mode-badge eval-mode-badge--${reportMode(report)}`}>{reportMode(report)}</span></dd></div>
        <div><dt>Model</dt><dd>{report.model || metrics.model || "—"}</dd></div>
        <div><dt>Pass@1</dt><dd>{rate(ratioValue(metrics.passAt1))}</dd></div>
        <div><dt>First-patch</dt><dd>{rate(metrics.firstPatchPassRate)}</dd></div>
        <div><dt>Repair triggered / succeeded</dt><dd>{count(metrics.repairTriggeredCount)} / {count(metrics.repairSuccessCount)}</dd></div>
        <div><dt>Median latency</dt><dd>{count(metrics.medianLatencyMs)} ms</dd></div>
        <div><dt>Total / cached tokens</dt><dd>{count(metrics.totalTokens)} / {count(metrics.cachedTokens)}</dd></div>
      </dl>
    </section>
  );
}

function EvalDashboardPanel() {
  const [tasks, setTasks] = useState([]);
  const [reports, setReports] = useState([]);
  const [selectedReportId, setSelectedReportId] = useState("");
  const selectedReportIdRef = useRef("");
  const [selectedArm, setSelectedArm] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    const [taskResult, reportResult] = await Promise.allSettled([
      Promise.resolve().then(() => typeof fetchEvalTasks === "function" ? fetchEvalTasks() : undefined),
      Promise.resolve().then(() => typeof fetchEvalReports === "function" ? fetchEvalReports() : undefined),
    ]);
    if (taskResult.status === "fulfilled") {
      const value = taskResult.value;
      setTasks(Array.isArray(value) ? value : Array.isArray(value?.tasks) ? value.tasks : []);
    } else {
      setTasks([]);
    }
    if (reportResult.status === "fulfilled") {
      const value = reportResult.value;
      const nextReports = Array.isArray(value)
        ? value
        : Array.isArray(value?.reports)
          ? value.reports
          : value?.latest
            ? [value.latest]
            : [];
      setReports(nextReports);
      const chosenId = selectedReportIdRef.current;
      const selectedStillExists = nextReports.some((report, index) => reportIdentity(report, index) === chosenId);
      const nextId = selectedStillExists ? chosenId : reportIdentity(nextReports[0], 0) || "";
      selectedReportIdRef.current = nextId;
      setSelectedReportId(nextId);
    } else {
      setReports([]);
    }
    if (taskResult.status === "rejected" || reportResult.status === "rejected") {
      setLoadError("Evaluation data could not be fully loaded.");
    }
    setLoading(false);
  }, []);

  useEffect(() => { loadData(); }, [loadData]);

  const selectedIndex = Math.max(0, reports.findIndex((report, index) => reportIdentity(report, index) === selectedReportId));
  const selectedReport = reports[selectedIndex] || reports[0] || null;
  const arms = useMemo(() => availableArms(selectedReport), [selectedReport]);
  const activeArm = arms.includes(selectedArm) ? selectedArm : (arms.includes("full-repair") ? "full-repair" : arms[0] || "");
  const reportResults = useMemo(() => resultRows(selectedReport, activeArm), [selectedReport, activeArm]);
  const resultMap = useMemo(() => {
    const map = new Map();
    reportResults.forEach((result) => {
      const id = result?.taskId || result?.id;
      if (id) map.set(id, [...(map.get(id) || []), result]);
    });
    return map;
  }, [reportResults]);

  return (
    <section className="eval-dashboard" aria-label="Evaluation dashboard">
      <header className="eval-report-header">
        <div className="eval-report-title">
          <p className="pane-kicker">Patchboard benchmark</p>
          <h2>Evaluation reports</h2>
        </div>
        <div className="eval-report-controls">
          <label htmlFor="eval-report-selector">Saved report</label>
          <select
            id="eval-report-selector"
            aria-label="Evaluation report"
            value={selectedReportId}
            disabled={reports.length === 0}
            onChange={(event) => {
              selectedReportIdRef.current = event.target.value;
              setSelectedReportId(event.target.value);
              setSelectedArm("");
            }}
          >
            {reports.length ? reports.map((report, index) => (
              <option key={`${reportIdentity(report, index)}-${index}`} value={reportIdentity(report, index)}>
                {reportFilename(report, index)}
              </option>
            )) : <option value={0}>No saved reports</option>}
          </select>
          <button className="button button-secondary eval-refresh" type="button" onClick={loadData} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      {loadError && <p className="eval-load-error" role="status">{loadError}</p>}
      <ReportIdentity report={selectedReport} index={selectedIndex} />

      {arms.length > 0 && (
        <div className="eval-arm-selector">
          <label htmlFor="eval-arm-selector">Ablation arm</label>
          <select id="eval-arm-selector" aria-label="Ablation arm" value={activeArm} onChange={(event) => setSelectedArm(event.target.value)}>
            {arms.map((arm) => <option key={arm} value={arm}>{arm}</option>)}
          </select>
        </div>
      )}

      {selectedReport?.runner === "ablationRunner" && Array.isArray(selectedReport.comparison) && (
        <AblationComparison comparison={selectedReport.comparison} />
      )}
      {selectedReport?.runner === "codingEvalRunner" && <SuiteSummary report={selectedReport} />}

      <section className="eval-section" aria-labelledby="eval-matrix-title">
        <div className="eval-section-heading">
          <div><p className="pane-kicker">Benchmark results</p><h3 id="eval-matrix-title">8-task Patchboard benchmark matrix</h3></div>
          <span className="eval-task-count">{count(tasks.length)} tasks</span>
        </div>
        {tasks.length ? (
          <div className="eval-table-scroll" role="region" aria-label="Patchboard task matrix" tabIndex="0">
            <table className="eval-table eval-task-table">
              <thead><tr>
                <th scope="col">Task</th><th scope="col">Title</th><th scope="col">Difficulty</th><th scope="col">Category</th>
                <th scope="col">Status</th><th scope="col">Public regression</th><th scope="col">Hidden acceptance</th>
                <th scope="col">Turns / Tools</th><th scope="col">Tokens</th><th scope="col">Duration</th>
              </tr></thead>
              <tbody>
                {tasks.map((task) => {
                  const trials = resultForTask(selectedReport, task.id, resultMap, activeArm);
                  const result = aggregateResults(trials);
                  const status = outcomeStatus(result);
                  const publicRegression = result?.publicPassed ?? result?.publicRegression?.passed ?? result?.publicVerification?.passed ?? result?.regressionPassed;
                  const hiddenAcceptance = result?.hiddenPassed ?? result?.hiddenAcceptance?.passed ?? result?.accepted;
                  const turns = resultCount(result, "turns", "turns");
                  const tools = resultCount(result, "toolCalls", "toolCalls");
                  return (
                    <tr key={task.id}>
                      <th scope="row">{task.id}</th>
                      <td>{task.title || "—"}</td>
                      <td>{task.difficulty || "—"}</td>
                      <td>{task.category || "—"}</td>
                      <td><span className={`eval-result-status eval-result-status--${status.toLowerCase().replaceAll(" ", "-")}`}>{status}</span></td>
                      <td>{typeof publicRegression === "boolean" ? (publicRegression ? "PASS" : "FAIL") : "Not run"}</td>
                      <td>{typeof hiddenAcceptance === "boolean" ? (hiddenAcceptance ? "PASS" : "FAIL") : "Not run"}</td>
                      <td>{count(turns)} / {count(tools)}</td>
                      <td>{count(result?.tokens ?? result?.totalTokens ?? result?.usage?.totalTokens)}</td>
                      <td>{count(result?.durationMs ?? result?.latencyMs)} ms</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="eval-empty">The benchmark task list is not available.</p>
        )}
      </section>
    </section>
  );
}

export { EvalDashboardPanel, reportFilename, resultRows, outcomeStatus };
