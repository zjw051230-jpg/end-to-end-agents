const fs = require("node:fs");
const path = require("node:path");
const { createEventStore, validateRunId } = require("./eventStore");
const { reduceRunEvents } = require("./runReducer");

const IN_FLIGHT_STATUSES = new Set(["queued", "running", "verifying", "repairing"]);

function createRunStore({
  runsDir = path.join(path.resolve(__dirname, "../../.."), ".ai-runs"),
  eventStore = createEventStore({ runsDir }),
} = {}) {
  const runs = new Map();
  loadHistoricalRuns();

  function loadHistoricalRuns() {
    if (!fs.existsSync(runsDir)) return;
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        validateRunId(entry.name);
      } catch (_) {
        continue;
      }
      const directory = path.join(runsDir, entry.name);
      const eventsPath = path.join(directory, "events.jsonl");
      const snapshotPath = path.join(directory, "snapshot.json");
      if (!fs.existsSync(eventsPath) && !fs.existsSync(snapshotPath)) continue;

      let snapshot = null;
      if (fs.existsSync(eventsPath)) {
        snapshot = reduceRunEvents(eventStore.readEvents(entry.name));
      }
      if (!snapshot && fs.existsSync(snapshotPath)) {
        snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
      }
      if (snapshot) runs.set(snapshot.id || entry.name, snapshot);
    }
  }

  function saveSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") throw new TypeError("snapshot is required");
    validateRunId(snapshot.id);
    const directory = path.join(runsDir, snapshot.id);
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, "snapshot.json");
    const temporaryPath = filePath + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(snapshot, null, 2), "utf8");
      fs.renameSync(temporaryPath, filePath);
    } catch (error) {
      try { fs.rmSync(temporaryPath, { force: true }); } catch (_) { /* best effort cleanup */ }
      throw error;
    }
    runs.set(snapshot.id, snapshot);
    return clone(snapshot);
  }

  function get(runId) {
    return runs.has(runId) ? clone(runs.get(runId)) : null;
  }

  function list() {
    return [...runs.values()]
      .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")))
      .map(clone);
  }

  function replayFromEvents(runId) {
    validateRunId(runId);
    const snapshot = reduceRunEvents(eventStore.readEvents(runId));
    if (!snapshot) return null;
    return saveSnapshot(snapshot);
  }

  function recoverInterruptedRuns() {
    const recovered = [];
    for (const run of list()) {
      const awaitingPlanApproval = run.status === "awaiting_plan_approval";
      if (!awaitingPlanApproval && !IN_FLIGHT_STATUSES.has(run.status)) continue;
      eventStore.append(run.id, "run.interrupted", {
        reason: awaitingPlanApproval
          ? "Service restarted while awaiting plan approval; use rerun to start a fresh execution"
          : "Service restarted while run was in progress",
      });
      recovered.push(replayFromEvents(run.id));
    }
    return recovered;
  }

  return { get, list, saveSnapshot, replayFromEvents, recoverInterruptedRuns, runsDir, eventStore };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

module.exports = { createRunStore };
