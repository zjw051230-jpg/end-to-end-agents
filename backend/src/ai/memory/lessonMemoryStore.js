const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_RECORD_CHARS = 600;
const DEFAULT_MEMORY_DIR = path.resolve(__dirname, "../../../../.ai-runs/memory");

function createLessonMemoryStore({ memoryDir = DEFAULT_MEMORY_DIR } = {}) {
  const filePath = path.join(path.resolve(memoryDir), "lessons.jsonl");
  return {
    distillRunLesson(input) {
      const lesson = distillRunLesson(input);
      appendCleanLine(filePath, lesson);
      return lesson;
    },
    retrieveRelevantLessons(options) {
      return retrieveRelevantLessons({ ...options, filePath });
    },
  };
}

function distillRunLesson({ runId, targetId, requirement, status, changedFiles = [], repairRounds = 0, failureReason, error, verificationReceipt } = {}) {
  const outcome = ["verified", "committed"].includes(status) ? "success" : "failure";
  const touchedPaths = unique((Array.isArray(changedFiles) ? changedFiles : []).map(sanitizePath).filter(Boolean)).slice(0, 8);
  const cleanRequirement = cleanText(requirement, 160);
  const reason = cleanText(failureReason || error?.code || verificationReceipt?.failureReason, 110);
  const keywords = unique(`${cleanRequirement} ${touchedPaths.join(" ")}`.toLowerCase().match(/[a-z0-9_-]{2,}/g) || []).slice(0, 12);
  const repairs = Number.isFinite(Number(repairRounds)) ? Math.max(0, Math.min(20, Math.floor(Number(repairRounds)))) : 0;
  const layerSummary = touchedPaths.length ? `Updated ${touchedPaths.slice(0, 3).join(", ")}` : "No scoped file changes were recorded";
  const lesson = {
    id: crypto.randomUUID(),
    runId: cleanText(runId, 48),
    targetId: cleanText(targetId, 80),
    outcome,
    keywords,
    touchedPaths,
    repairRounds: repairs,
    takeaway: outcome === "success"
      ? cleanText(`${layerSummary}; ${repairs ? `self-repair succeeded after ${repairs} repair round${repairs === 1 ? "" : "s"}` : "verification succeeded"}.`, 180)
      : cleanText(`Avoid repeating this approach; verify changes against the registered checks and inspect the scoped failure before retrying. ${reason ? `Failure: ${reason}.` : ""}`, 220),
    pitfall: outcome === "success" ? null : cleanText(`${reason || "Run failed or stalled"}${touchedPaths.length ? `; affected ${touchedPaths.slice(0, 2).join(", ")}` : ""}`, 150),
    createdAt: new Date().toISOString(),
  };
  return fitRecord(lesson);
}

function retrieveRelevantLessons({ targetId, query = "", candidatePaths = [], limit = 3, maxChars = 1200, filePath, memoryDir } = {}) {
  const sourcePath = filePath || path.join(path.resolve(memoryDir || DEFAULT_MEMORY_DIR), "lessons.jsonl");
  const safeLimit = Math.max(0, Math.min(20, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 3));
  const safeMax = Math.max(0, Math.min(1200, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 1200));
  if (!targetId || safeLimit === 0 || safeMax === 0) return { lessons: [], digestText: "" };
  const queryTokens = new Set(cleanText(query, 1000).toLowerCase().match(/[a-z0-9_-]{2,}/g) || []);
  const paths = (Array.isArray(candidatePaths) ? candidatePaths : []).map(sanitizePath).filter(Boolean);
  const lessons = readLessons(sourcePath)
    .filter((lesson) => lesson.targetId === cleanText(targetId, 80))
    .map((lesson) => ({ lesson, score: lessonScore(lesson, queryTokens, paths) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.lesson.createdAt.localeCompare(a.lesson.createdAt));
  const selected = balancedSelection(lessons, safeLimit);
  const fitting = [];
  for (const { lesson } of selected) {
    const next = [...fitting, lesson];
    if (formatDigest(next).length <= safeMax) fitting.push(lesson);
  }
  return { lessons: fitting, digestText: formatDigest(fitting) };
}

function lessonScore(lesson, queryTokens, candidatePaths) {
  let score = (lesson.keywords || []).reduce((sum, token) => sum + (queryTokens.has(token) ? 2 : 0), 0);
  const lessonTokens = new Set((lesson.touchedPaths || []).join(" ").toLowerCase().match(/[a-z0-9_-]{2,}/g) || []);
  for (const token of queryTokens) if (lessonTokens.has(token)) score += 1;
  for (const candidate of candidatePaths) for (const touched of lesson.touchedPaths || []) {
    if (pathPrefixOverlap(candidate, touched)) score += 4;
  }
  return score;
}

function balancedSelection(entries, limit) {
  const selected = [];
  for (const outcome of ["success", "failure"]) {
    const entry = entries.find((item) => item.lesson.outcome === outcome && !selected.includes(item));
    if (entry && selected.length < limit) selected.push(entry);
  }
  for (const entry of entries) if (selected.length < limit && !selected.includes(entry)) selected.push(entry);
  return selected;
}

function formatDigest(lessons) {
  return lessons.map((lesson) => `- ${lesson.outcome}: ${lesson.outcome === "success" ? lesson.takeaway : lesson.pitfall || lesson.takeaway}`).join("\n");
}

function readLessons(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines.flatMap((line) => {
      try {
        const item = JSON.parse(line);
        return item && typeof item === "object" && typeof item.targetId === "string" ? [item] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

function appendCleanLine(filePath, lesson) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(filePath, "a+", 0o600);
    const stat = fs.fstatSync(fd);
    if (stat.size > 0) {
      const tail = Buffer.alloc(Math.min(stat.size, 8192));
      fs.readSync(fd, tail, 0, tail.length, stat.size - tail.length);
      const lastNewline = tail.lastIndexOf(10);
      if (tail[tail.length - 1] !== 10) {
        const truncateTo = lastNewline < 0 ? stat.size - tail.length : stat.size - tail.length + lastNewline + 1;
        fs.ftruncateSync(fd, truncateTo);
      }
    }
    fs.writeSync(fd, `${JSON.stringify(lesson)}\n`);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function fitRecord(lesson) {
  while (JSON.stringify(lesson).length > MAX_RECORD_CHARS) {
    if (lesson.keywords.length) lesson.keywords.pop();
    else if (lesson.touchedPaths.length) lesson.touchedPaths.pop();
    else if (lesson.takeaway.length > 50) lesson.takeaway = lesson.takeaway.slice(0, -20);
    else if (lesson.pitfall) lesson.pitfall = lesson.pitfall.slice(0, -20) || null;
    else break;
  }
  return lesson;
}

function cleanText(value, max) {
  return String(value == null ? "" : value)
    .replace(/(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+)/gi, "[redacted]")
    .replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ").trim().slice(0, max);
}

function sanitizePath(value) {
  const clean = cleanText(value, 120).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..") || /(?:^|\/)(?:\.env(?:\.local)?|key)(?:\/|$)/i.test(clean)) return "";
  return clean;
}

function unique(values) { return [...new Set(values)]; }
function pathPrefixOverlap(a, b) { return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); }

module.exports = { createLessonMemoryStore, distillRunLesson, retrieveRelevantLessons };
