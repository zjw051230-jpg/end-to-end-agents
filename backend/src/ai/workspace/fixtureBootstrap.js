const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const bootstrapFlights = new Map();
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "Patchboard Bot",
  GIT_AUTHOR_EMAIL: "patchboard@end-to-end-agents.local",
  GIT_COMMITTER_NAME: "Patchboard Bot",
  GIT_COMMITTER_EMAIL: "patchboard@end-to-end-agents.local",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  TZ: "UTC",
};

function git(args, cwd, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...GIT_IDENTITY, ...env },
  }).trim();
}

function listFixtureFiles(fixturePath) {
  const files = [];
  const walk = (absoluteDir, relativeDir = "") => {
    const entries = fs.readdirSync(absoluteDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."))
      .sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const absolutePath = path.join(absoluteDir, entry.name);
      const stats = fs.lstatSync(absolutePath);
      if (stats.isDirectory()) {
        walk(absolutePath, relativePath);
      } else if (stats.isFile() || stats.isSymbolicLink()) {
        files.push({ absolutePath, relativePath, stats });
      }
    }
  };
  walk(fixturePath);
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"));
}

function computeFixtureFingerprint(fixturePath) {
  const resolvedFixturePath = path.resolve(fixturePath);
  if (!fs.existsSync(resolvedFixturePath) || !fs.statSync(resolvedFixturePath).isDirectory()) {
    const error = new Error(`Fixture directory was not found: ${resolvedFixturePath}`);
    error.code = "FIXTURE_NOT_FOUND";
    throw error;
  }

  const hash = crypto.createHash("sha256");
  for (const file of listFixtureFiles(resolvedFixturePath)) {
    const relativePath = file.relativePath.split(path.sep).join("/");
    hash.update(`${relativePath}\0${file.stats.mode & 0o111}\0`);
    if (file.stats.isSymbolicLink()) {
      hash.update(`symlink\0${fs.readlinkSync(file.absolutePath)}\0`);
    } else {
      const contents = fs.readFileSync(file.absolutePath);
      hash.update(`file\0${contents.length}\0`);
      hash.update(contents);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function copyFixtureFiles(fixturePath, destination) {
  for (const file of listFixtureFiles(fixturePath)) {
    const target = path.join(destination, ...file.relativePath.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (file.stats.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(file.absolutePath), target);
    } else {
      fs.copyFileSync(file.absolutePath, target);
      fs.chmodSync(target, file.stats.mode & 0o777);
    }
  }
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function verifyBootstrap(fixtureFingerprint, bootstrapDir, fingerprintPath) {
  try {
    if (fs.readFileSync(fingerprintPath, "utf8").trim() !== fixtureFingerprint) return null;
    const status = git(["status", "--porcelain", "--untracked-files=all"], bootstrapDir);
    if (status) return null;
    const baseCommit = git(["rev-parse", "--verify", "HEAD^{commit}"], bootstrapDir);
    const branch = git(["branch", "--show-current"], bootstrapDir);
    const commitCount = Number(git(["rev-list", "--count", "HEAD"], bootstrapDir));
    if (branch !== "main" || commitCount !== 4) return null;
    return { repoPath: bootstrapDir, baseCommit, branch: "main", commitCount: 4, fingerprint: fixtureFingerprint };
  } catch {
    return null;
  }
}

function commitGroup(repoPath, paths, message, date) {
  if (paths.length) git(["add", "-A", "--", ...paths], repoPath);
  git(["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", message], repoPath, {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
}

function buildBootstrap(fixturePath, bootstrapDir, fingerprint) {
  const resolvedFixturePath = path.resolve(fixturePath);
  const destination = path.resolve(bootstrapDir);
  if (isWithin(resolvedFixturePath, destination)) {
    const error = new Error("Bootstrap repository must be outside the fixture directory");
    error.code = "BOOTSTRAP_PATH_INVALID";
    throw error;
  }

  const parentDir = path.dirname(destination);
  fs.mkdirSync(parentDir, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tempDir = path.join(parentDir, `.${path.basename(destination)}.build-${suffix}`);
  const backupDir = path.join(parentDir, `.${path.basename(destination)}.backup-${suffix}`);
  const fingerprintPath = `${destination}.fingerprint`;
  const fingerprintTemp = `${fingerprintPath}.tmp-${suffix}`;
  const hadDestination = fs.existsSync(destination);
  const previousFingerprint = fs.existsSync(fingerprintPath) ? fs.readFileSync(fingerprintPath) : null;

  try {
    fs.mkdirSync(tempDir, { recursive: true });
    copyFixtureFiles(resolvedFixturePath, tempDir);
    git(["init"], tempDir);
    git(["symbolic-ref", "HEAD", "refs/heads/main"], tempDir);
    git(["-c", "core.autocrlf=false", "config", "core.filemode", "true"], tempDir);

    commitGroup(tempDir, ["README.md", "package.json", "data"], "Seed Patchboard core metadata", "2026-01-01T00:00:00Z");
    commitGroup(tempDir, ["src/domain", "src/storage"], "Add Patchboard domain and storage", "2026-01-01T00:01:00Z");
    commitGroup(tempDir, ["src/services", "src/routes", "src/app.js", "src/server.js"], "Add Patchboard services and app", "2026-01-01T00:02:00Z");

    const alreadyCommitted = new Set([
      "README.md",
      "package.json",
      ...listFixtureFiles(resolvedFixturePath)
        .map((file) => file.relativePath)
        .filter((file) => file.startsWith("data/")
          || file.startsWith("src/domain/")
          || file.startsWith("src/storage/")
          || file.startsWith("src/services/")
          || file.startsWith("src/routes/")
          || file === "src/app.js"
          || file === "src/server.js"),
    ]);
    const finalGroup = listFixtureFiles(resolvedFixturePath)
      .map((file) => file.relativePath)
      .filter((file) => !alreadyCommitted.has(file));
    commitGroup(tempDir, finalGroup, "Add Patchboard UI and tests", "2026-01-01T00:03:00Z");

    const status = git(["status", "--porcelain", "--untracked-files=all"], tempDir);
    if (status) throw new Error("Bootstrap repository did not build cleanly");

    if (hadDestination) fs.renameSync(destination, backupDir);
    fs.renameSync(tempDir, destination);
    fs.writeFileSync(fingerprintTemp, `${fingerprint}\n`, { mode: 0o600 });
    fs.renameSync(fingerprintTemp, fingerprintPath);
    if (hadDestination) fs.rmSync(backupDir, { recursive: true, force: true });
    return {
      repoPath: destination,
      baseCommit: git(["rev-parse", "--verify", "HEAD^{commit}"], destination),
      branch: "main",
      commitCount: 4,
      fingerprint,
    };
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(fingerprintTemp, { force: true });
    if (fs.existsSync(backupDir)) {
      fs.rmSync(destination, { recursive: true, force: true });
      fs.renameSync(backupDir, destination);
      if (previousFingerprint) fs.writeFileSync(fingerprintPath, previousFingerprint);
      else fs.rmSync(fingerprintPath, { force: true });
    }
    throw error;
  }
}

async function ensureBootstrapRepo({ fixturePath, bootstrapDir } = {}) {
  if (!fixturePath || !bootstrapDir) {
    const error = new Error("fixturePath and bootstrapDir are required");
    error.code = "BOOTSTRAP_ARGUMENTS_REQUIRED";
    throw error;
  }
  const resolvedFixturePath = path.resolve(fixturePath);
  const resolvedBootstrapDir = path.resolve(bootstrapDir);
  const flightKey = resolvedBootstrapDir;
  if (bootstrapFlights.has(flightKey)) return bootstrapFlights.get(flightKey);

  const build = Promise.resolve().then(() => {
    const fingerprint = computeFixtureFingerprint(resolvedFixturePath);
    const existing = fs.existsSync(resolvedBootstrapDir)
      ? verifyBootstrap(fingerprint, resolvedBootstrapDir, `${resolvedBootstrapDir}.fingerprint`)
      : null;
    return existing || buildBootstrap(resolvedFixturePath, resolvedBootstrapDir, fingerprint);
  });
  bootstrapFlights.set(flightKey, build);
  try {
    return await build;
  } finally {
    if (bootstrapFlights.get(flightKey) === build) bootstrapFlights.delete(flightKey);
  }
}

module.exports = { ensureBootstrapRepo, computeFixtureFingerprint };
