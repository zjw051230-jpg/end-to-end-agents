const fs = require("node:fs");
const path = require("node:path");

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function createEventStore({ runsDir = path.join(path.resolve(__dirname, "../../.."), ".ai-runs") } = {}) {
  const nextSeq = new Map();
  const listeners = new Map();

  function runDirectory(runId) {
    validateRunId(runId);
    return path.join(runsDir, runId);
  }

  function append(runId, type, payload = {}) {
    const directory = runDirectory(runId);
    if (typeof type !== "string" || !type.trim()) throw new TypeError("event type is required");
    const sequence = nextSeq.has(runId) ? nextSeq.get(runId) : readLastSequence(runId);
    const event = {
      runId,
      seq: sequence + 1,
      timestamp: new Date().toISOString(),
      type,
      payload: payload == null ? {} : payload,
    };

    fs.mkdirSync(directory, { recursive: true });
    const eventsPath = path.join(directory, "events.jsonl");
    repairTrailingLine(eventsPath);
    fs.appendFileSync(eventsPath, JSON.stringify(event) + "\n", "utf8");
    nextSeq.set(runId, event.seq);

    const runListeners = listeners.get(runId);
    if (runListeners) {
      for (const listener of [...runListeners]) {
        try {
          listener(event);
        } catch (_) {
          // A disconnected or broken event consumer must not interrupt execution.
        }
      }
    }

    return event;
  }

  function readEvents(runId, { afterSeq = 0 } = {}) {
    const filePath = path.join(runDirectory(runId), "events.jsonl");
    if (!fs.existsSync(filePath)) return [];
    const contents = fs.readFileSync(filePath, "utf8");
    if (!contents) return [];
    const lines = contents.split("\n");
    const hasTrailingNewline = contents.endsWith("\n");
    const events = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event && Number.isFinite(event.seq) && event.seq > Number(afterSeq || 0)) events.push(event);
      } catch (error) {
        const isTruncatedLastLine = index === lines.length - 1 && !hasTrailingNewline;
        if (!isTruncatedLastLine) throw error;
      }
    }

    return events;
  }

  function subscribe(runId, listener) {
    runDirectory(runId);
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    let runListeners = listeners.get(runId);
    if (!runListeners) {
      runListeners = new Set();
      listeners.set(runId, runListeners);
    }
    runListeners.add(listener);
    return () => {
      runListeners.delete(listener);
      if (runListeners.size === 0) listeners.delete(runId);
    };
  }

  function writeArtifact(runId, artifactName, content) {
    const normalizedName = validateArtifactName(artifactName);
    const directory = runDirectory(runId);
    const artifactDirectory = path.join(directory, "artifacts");
    const filePath = path.join(artifactDirectory, ...normalizedName.split("/"));
    const relativePath = path.posix.join("artifacts", normalizedName);
    const data = toBuffer(content);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = filePath + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    try {
      fs.writeFileSync(temporaryPath, data);
      fs.renameSync(temporaryPath, filePath);
    } catch (error) {
      try { fs.rmSync(temporaryPath, { force: true }); } catch (_) { /* best effort cleanup */ }
      throw error;
    }
    return {
      name: normalizedName,
      path: relativePath,
      bytes: data.byteLength,
      updatedAt: new Date().toISOString(),
    };
  }

  function readArtifact(runId, artifactName) {
    const normalizedName = validateArtifactName(artifactName);
    const filePath = path.join(runDirectory(runId), "artifacts", ...normalizedName.split("/"));
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return fs.readFileSync(filePath, "utf8");
  }

  function listArtifacts(runId) {
    const directory = path.join(runDirectory(runId), "artifacts");
    if (!fs.existsSync(directory)) return [];
    const artifacts = [];
    function visit(currentDirectory, prefix = "") {
      for (const entry of fs.readdirSync(currentDirectory, { withFileTypes: true })) {
        const absolute = path.join(currentDirectory, entry.name);
        const name = prefix ? prefix + "/" + entry.name : entry.name;
        if (entry.isDirectory()) visit(absolute, name);
        else if (entry.isFile()) {
          const stat = fs.statSync(absolute);
          artifacts.push({
            name,
            path: path.posix.join("artifacts", name),
            bytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
          });
        }
      }
    }
    visit(directory);
    return artifacts.sort((left, right) => left.name.localeCompare(right.name));
  }

  function readLastSequence(runId) {
    const events = readEvents(runId);
    return events.reduce((maximum, event) => Math.max(maximum, event.seq), 0);
  }

  return { append, readEvents, subscribe, writeArtifact, readArtifact, listArtifacts, runsDir };
}

function validateRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new TypeError("Invalid runId");
  }
}

function validateArtifactName(artifactName) {
  if (typeof artifactName !== "string" || !artifactName || artifactName.includes("\0")) {
    throw new TypeError("Invalid artifact path");
  }
  const normalized = artifactName.replace(/\\/g, "/");
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(artifactName) || /^[A-Za-z]:/.test(artifactName)) {
    throw new TypeError("Artifact path must be relative");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..")) throw new TypeError("Artifact path cannot contain '..'");
  const safeSegments = segments.filter((segment) => segment && segment !== ".");
  if (safeSegments.length === 0) throw new TypeError("Invalid artifact path");
  return safeSegments.join("/");
}

function toBuffer(content) {
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (typeof content === "string") return Buffer.from(content, "utf8");
  return Buffer.from(JSON.stringify(content), "utf8");
}

function repairTrailingLine(filePath) {
  if (!fs.existsSync(filePath)) return;
  const contents = fs.readFileSync(filePath, "utf8");
  if (!contents || contents.endsWith("\n")) return;
  const previousNewline = contents.lastIndexOf("\n");
  const trailingLine = contents.slice(previousNewline + 1);
  try {
    JSON.parse(trailingLine);
    fs.appendFileSync(filePath, "\n", "utf8");
  } catch (_) {
    fs.truncateSync(filePath, previousNewline + 1);
  }
}

module.exports = { createEventStore, validateRunId, validateArtifactName };
