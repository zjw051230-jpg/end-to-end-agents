const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const bootstrapFlights = new Map();
const LOCK_TIMEOUT_MS = 60000;
const EMPTY_LOCK_STALE_MS = 5000;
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

const COMMIT_GROUPS = [
  { message: "Seed Patchboard core metadata", date: "2026-01-01T00:00:00Z", paths: ["README.md", "package.json", "data"] },
  { message: "Add Patchboard domain and storage", date: "2026-01-01T00:01:00Z", paths: ["src/domain", "src/storage"] },
  { message: "Add Patchboard services and app", date: "2026-01-01T00:02:00Z", paths: ["src/services", "src/routes", "src/app.js", "src/server.js"] },
  { message: "Add Patchboard UI and tests", date: "2026-01-01T00:03:00Z", paths: [] },
];

function git(args, cwd, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...GIT_IDENTITY, ...env },
  }).trim();
}

function gitBuffer(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...GIT_IDENTITY },
  });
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
    const executableBits = file.stats.isSymbolicLink() ? 0o111 : file.stats.mode & 0o111;
    hash.update(`${relativePath}\0${executableBits}\0`);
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

function computeGitTreeFingerprint(repoPath) {
  const listing = gitBuffer(["ls-tree", "-r", "-z", "--full-tree", "HEAD"], repoPath).toString("utf8");
  const files = listing.split("\0").filter(Boolean).map((record) => {
    const tabIndex = record.indexOf("\t");
    const [mode, type, objectId] = record.slice(0, tabIndex).split(" ");
    return { mode, type, objectId, relativePath: record.slice(tabIndex + 1) };
  }).filter((file) => !file.relativePath.split("/").some((segment) => segment.startsWith(".")))
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"));

  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const executableBits = file.mode === "120000" || file.mode === "100755" ? 0o111 : 0;
    hash.update(`${file.relativePath}\0${executableBits}\0`);
    const contents = gitBuffer(["cat-file", "blob", file.objectId], repoPath);
    if (file.mode === "120000") {
      hash.update(`symlink\0${contents.toString("utf8")}\0`);
    } else {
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

function matchesDeterministicHistory(repoPath) {
  try {
    const commits = git(["rev-list", "--reverse", "HEAD"], repoPath).split("\n");
    if (commits.length !== COMMIT_GROUPS.length) return false;
    for (let index = 0; index < commits.length; index += 1) {
      const commit = commits[index];
      const parents = git(["rev-list", "--parents", "-n", "1", commit], repoPath).split(" ").slice(1);
      const expectedParents = index === 0 ? [] : [commits[index - 1]];
      if (parents.length !== expectedParents.length || parents.some((parent, parentIndex) => parent !== expectedParents[parentIndex])) return false;
      if (git(["show", "-s", "--format=%s", commit], repoPath) !== COMMIT_GROUPS[index].message) return false;
      const metadata = git(["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%at%x00%ct", commit], repoPath).split("\0");
      const expectedTimestamp = String(Date.parse(COMMIT_GROUPS[index].date) / 1000);
      if (metadata[0] !== GIT_IDENTITY.GIT_AUTHOR_NAME
        || metadata[1] !== GIT_IDENTITY.GIT_AUTHOR_EMAIL
        || metadata[2] !== GIT_IDENTITY.GIT_COMMITTER_NAME
        || metadata[3] !== GIT_IDENTITY.GIT_COMMITTER_EMAIL
        || metadata[4] !== expectedTimestamp
        || metadata[5] !== expectedTimestamp) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function verifyBootstrap(fixtureFingerprint, expectedBaseCommit, repoPath) {
  try {
    if (!fs.statSync(repoPath).isDirectory()) return null;
    if (git(["status", "--porcelain", "--untracked-files=all"], repoPath)) return null;
    const baseCommit = git(["rev-parse", "--verify", "HEAD^{commit}"], repoPath);
    const branch = git(["branch", "--show-current"], repoPath);
    const commitCount = Number(git(["rev-list", "--count", "HEAD"], repoPath));
    if (baseCommit !== expectedBaseCommit
      || branch !== "main"
      || commitCount !== COMMIT_GROUPS.length
      || !matchesDeterministicHistory(repoPath)
      || computeGitTreeFingerprint(repoPath) !== fixtureFingerprint) return null;
    return { repoPath, baseCommit, branch: "main", commitCount, fingerprint: fixtureFingerprint };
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

function buildBootstrapGeneration(fixturePath, bootstrapDir, fingerprint) {
  const resolvedFixturePath = path.resolve(fixturePath);
  const destination = path.resolve(bootstrapDir);
  if (isWithin(resolvedFixturePath, destination)) {
    const error = new Error("Bootstrap repository must be outside the fixture directory");
    error.code = "BOOTSTRAP_PATH_INVALID";
    throw error;
  }

  const generationsRoot = `${destination}.generations`;
  fs.mkdirSync(generationsRoot, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const tempDir = path.join(generationsRoot, `.build-${suffix}`);
  fs.mkdirSync(tempDir);

  try {
    copyFixtureFiles(resolvedFixturePath, tempDir);
    git(["init"], tempDir);
    git(["symbolic-ref", "HEAD", "refs/heads/main"], tempDir);
    git(["-c", "core.autocrlf=false", "config", "core.filemode", "true"], tempDir);

    commitGroup(tempDir, COMMIT_GROUPS[0].paths, COMMIT_GROUPS[0].message, COMMIT_GROUPS[0].date);
    commitGroup(tempDir, COMMIT_GROUPS[1].paths, COMMIT_GROUPS[1].message, COMMIT_GROUPS[1].date);
    commitGroup(tempDir, COMMIT_GROUPS[2].paths, COMMIT_GROUPS[2].message, COMMIT_GROUPS[2].date);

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
    commitGroup(tempDir, finalGroup, COMMIT_GROUPS[3].message, COMMIT_GROUPS[3].date);

    const status = git(["status", "--porcelain", "--untracked-files=all"], tempDir);
    if (status) throw new Error("Bootstrap repository did not build cleanly");
    const baseCommit = git(["rev-parse", "--verify", "HEAD^{commit}"], tempDir);
    if (!verifyBootstrap(fingerprint, baseCommit, tempDir)) throw new Error("Bootstrap history did not match the fixture");

    const generationBase = `${path.basename(destination)}-${fingerprint}-${baseCommit}`;
    let generationPath = path.join(generationsRoot, generationBase);
    if (fs.existsSync(generationPath)) {
      if (verifyBootstrap(fingerprint, baseCommit, generationPath)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        return { repoPath: generationPath, baseCommit, branch: "main", commitCount: 4, fingerprint };
      }
      generationPath = path.join(generationsRoot, `${generationBase}-${crypto.randomBytes(6).toString("hex")}`);
    }

    fs.renameSync(tempDir, generationPath);
    return { repoPath: generationPath, baseCommit, branch: "main", commitCount: 4, fingerprint };
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function readPublishedMetadata(metadataPath, generationsRoot) {
  try {
    const metadataStats = fs.lstatSync(metadataPath);
    if (!metadataStats.isFile() || metadataStats.isSymbolicLink()) return null;
    const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    if (typeof metadata.fingerprint !== "string" || typeof metadata.baseCommit !== "string" || typeof metadata.generationPath !== "string") return null;
    const repoPath = path.resolve(path.dirname(generationsRoot), metadata.generationPath);
    if (!isWithin(generationsRoot, repoPath)) return null;
    const generationStats = fs.lstatSync(repoPath);
    if (!generationStats.isDirectory() || generationStats.isSymbolicLink()) return null;
    const realRoot = fs.realpathSync(generationsRoot);
    const realRepoPath = fs.realpathSync(repoPath);
    if (!isWithin(realRoot, realRepoPath)) return null;
    return { ...metadata, repoPath };
  } catch {
    return null;
  }
}

function writePublishedMetadata(metadataPath, metadata) {
  const temporaryPath = `${metadataPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(temporaryPath, metadataPath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

function reclaimStaleLock(lockDir) {
  let lockStats;
  try {
    lockStats = fs.lstatSync(lockDir);
  } catch (error) {
    return Boolean(error && error.code === "ENOENT");
  }
  if (!lockStats.isDirectory() || lockStats.isSymbolicLink()) return false;

  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  } catch {
    if (Date.now() - lockStats.mtimeMs < EMPTY_LOCK_STALE_MS) return false;
  }
  if (owner && processIsAlive(owner.pid)) return false;

  const stalePath = `${lockDir}.stale-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(lockDir, stalePath);
    fs.rmSync(stalePath, { recursive: true, force: true });
    return true;
  } catch (error) {
    return Boolean(error && error.code === "ENOENT");
  }
}

async function acquireBootstrapLock(lockDir) {
  const startedAt = Date.now();
  const token = crypto.randomUUID();
  while (Date.now() - startedAt < LOCK_TIMEOUT_MS) {
    try {
      fs.mkdirSync(lockDir);
      try {
        fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }), { flag: "wx", mode: 0o600 });
      } catch (error) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        throw error;
      }
      return () => {
        try {
          const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
          if (owner.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // A replaced or already-reclaimed lock is not ours to remove.
        }
      };
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      reclaimStaleLock(lockDir);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const error = new Error(`Timed out waiting for bootstrap lock: ${lockDir}`);
  error.code = "BOOTSTRAP_LOCK_TIMEOUT";
  throw error;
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

  const build = (async () => {
    const parentDir = path.dirname(resolvedBootstrapDir);
    fs.mkdirSync(parentDir, { recursive: true });
    const lockDir = `${resolvedBootstrapDir}.lock`;
    const releaseLock = await acquireBootstrapLock(lockDir);
    try {
      const fingerprint = computeFixtureFingerprint(resolvedFixturePath);
      const generationsRoot = `${resolvedBootstrapDir}.generations`;
      fs.mkdirSync(generationsRoot, { recursive: true });
      const metadataPath = `${resolvedBootstrapDir}.fingerprint`;
      const published = readPublishedMetadata(metadataPath, generationsRoot);
      const existing = published && published.fingerprint === fingerprint
        ? verifyBootstrap(fingerprint, published.baseCommit, published.repoPath)
        : null;
      if (existing) return existing;

      const result = buildBootstrapGeneration(resolvedFixturePath, resolvedBootstrapDir, fingerprint);
      const relativeGenerationPath = path.relative(parentDir, result.repoPath);
      writePublishedMetadata(metadataPath, {
        fingerprint: result.fingerprint,
        baseCommit: result.baseCommit,
        generationPath: relativeGenerationPath,
      });
      return result;
    } finally {
      releaseLock();
    }
  })();

  bootstrapFlights.set(flightKey, build);
  try {
    return await build;
  } finally {
    if (bootstrapFlights.get(flightKey) === build) bootstrapFlights.delete(flightKey);
  }
}

module.exports = { ensureBootstrapRepo, computeFixtureFingerprint };
