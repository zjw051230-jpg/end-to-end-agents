import React, { useCallback, useEffect, useMemo, useState } from "react";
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

function resultRows(report) {
  if (Array.isArray(report?.results)) return report.results;
  if (report?.runner === "ablationRunner") {
    const armResults = report?.byArm?.["full-repair"]?.results;
    if (Array.isArray(armResults)) return armResults;
  }
  return [];
}

function resultForTask(report, taskId, resultMap) {
  const direct = resultMap.get(taskId);
  if (direct) return direct;
  const matrixRow = Array.isArray(report?.matrix)
    ? report.matrix.find((row) => (row.taskId || row.id) === taskId)
    : null;
  const fullRepair = matrixRow?.arms?.["full-repair"];
  return fullRepair ? fullRepair : null;
}

function outcomeStatus(result) {
  if (!result) return "Not run";
  const publicPassed = result.publicRegression?.passed ?? result.publicVerification?.passed ?? result.regressionPassed;
  const accepted = result.accepted ?? result.hiddenAcceptance?.passed;
  if (result.passed === true || (result.verified === true && accepted === true && publicPassed === true)) return "PASS";
  return "FAIL";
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
  const [selectedReportIndex, setSelectedReportIndex] = useState(0);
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
      setSelectedReportIndex(0);
    } else {
      setReports([]);
    }
    if (taskResult.status === "rejected" || reportResult.status === "rejected") {
      setLoadError("Evaluation data could not be fully loaded.");
    }
    setLoading(false);
  }, []);

  useEffect(() => { loadData(); }, [loadData]);

  const selectedReport = reports[selectedReportIndex] || reports[0] || null;
  const selectedIndex = reports[selectedReportIndex] ? selectedReportIndex : 0;
  const reportResults = useMemo(() => resultRows(selectedReport), [selectedReport]);
  const resultMap = useMemo(() => {
    const map = new Map();
    reportResults.forEach((result) => {
      const id = result?.taskId || result?.id;
      if (id && !map.has(id)) map.set(id, result);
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
            value={selectedIndex}
            disabled={reports.length === 0}
            onChange={(event) => setSelectedReportIndex(Number(event.target.value))}
          >
            {reports.length ? reports.map((report, index) => (
              <option key={`${reportFilename(report, index)}-${index}`} value={index}>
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
                  const result = resultForTask(selectedReport, task.id, resultMap);
                  const status = outcomeStatus(result);
                  const publicRegression = result?.publicRegression?.passed ?? result?.publicVerification?.passed ?? result?.regressionPassed;
                  const hiddenAcceptance = result?.hiddenAcceptance?.passed ?? result?.accepted;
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
                      <td>{count(result?.usage?.totalTokens ?? result?.totalTokens)}</td>
                      <td>{count(result?.durationMs)} ms</td>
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
