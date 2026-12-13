const DEFAULT_PATCHBOARD_PROFILES = Object.freeze([
  { id: "unit", description: "Run Patchboard domain and service tests", runner: "node-test-harness", command: process.execPath, args: ["tests/domain", "tests/services"], timeoutMs: 30000, maxOutputBytes: 65536, shell: false },
  { id: "api", description: "Run Patchboard API tests", runner: "node-test-harness", command: process.execPath, args: ["tests/api"], timeoutMs: 30000, maxOutputBytes: 65536, shell: false },
  { id: "ui", description: "Run Patchboard UI tests", runner: "node-test-harness", command: process.execPath, args: ["tests/ui"], timeoutMs: 30000, maxOutputBytes: 65536, shell: false },
  { id: "full", description: "Run the complete Patchboard test suite", runner: "node-test-harness", command: process.execPath, args: ["tests"], timeoutMs: 60000, maxOutputBytes: 65536, shell: false },
]);

function normalizeCustomProfiles(customProfiles) {
  if (!customProfiles) return [];
  const values = Array.isArray(customProfiles) ? customProfiles : Object.values(customProfiles);
  if (!values.every((profile) => profile && typeof profile === "object")) {
    throw new TypeError("customProfiles must be an array or object of profiles");
  }
  return values;
}

function resolveVerificationProfiles(targetKind, customProfiles) {
  const supportsPatchboard = targetKind === undefined || targetKind === null || targetKind === "patchboard" || targetKind === "builtin_fixture";
  const profiles = new Map((supportsPatchboard ? DEFAULT_PATCHBOARD_PROFILES : []).map((profile) => [profile.id, { ...profile, args: [...profile.args] }]));
  for (const custom of normalizeCustomProfiles(customProfiles)) {
    if (typeof custom.id !== "string" || !custom.id.trim()) throw new TypeError("Every verification profile requires an id");
    if (typeof custom.command !== "string" || !Array.isArray(custom.args) || custom.args.some((argument) => typeof argument !== "string")) {
      throw new TypeError(`Verification profile ${custom.id} requires a command and string args`);
    }
    profiles.set(custom.id, {
      description: "Registered host verification profile",
      timeoutMs: 30000,
      maxOutputBytes: 65536,
      ...custom,
      args: [...custom.args],
      shell: false,
    });
  }
  return [...profiles.values()];
}

function getVerificationProfile(profiles, profileId) {
  const profile = (profiles || []).find((item) => item && item.id === profileId);
  if (!profile) {
    const error = new Error(`Verification profile is not registered: ${profileId}`);
    error.code = "UNKNOWN_VERIFICATION_PROFILE";
    throw error;
  }
  return profile;
}

module.exports = { DEFAULT_PATCHBOARD_PROFILES, resolveVerificationProfiles, getVerificationProfile };
