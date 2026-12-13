const { createWorkspacePolicy } = require("../workspace/workspacePolicy");

function buildTaskSpec({ requirement, acceptanceCriteria = [], constraints = [], skillHints = [] } = {}) {
  if (typeof requirement !== "string" || !requirement.trim()) throw new TypeError("requirement is required");
  return {
    requirement: requirement.trim(),
    acceptanceCriteria: normalizeStrings(acceptanceCriteria),
    constraints: normalizeStrings(constraints),
    skillHints: normalizeStrings(skillHints),
    skillHintsAdvisory: true,
  };
}

function buildExecutionPolicy({ workspace, targetKind, writablePrefixes, verificationProfiles = [], budgets = {} } = {}) {
  const workspaceRoot = typeof workspace === "string" ? workspace : workspace?.workspacePath || workspace?.root;
  if (!workspaceRoot) throw new TypeError("workspace workspacePath is required");
  const normalizedPrefixes = writablePrefixes === undefined ? undefined : normalizeStrings(writablePrefixes);
  const policy = createWorkspacePolicy({ workspaceRoot, ...(normalizedPrefixes ? { writablePrefixes: normalizedPrefixes } : {}) });
  return {
    workspaceRoot,
    targetKind: targetKind || "unknown",
    writablePrefixes: normalizedPrefixes || null,
    verificationProfiles: Array.isArray(verificationProfiles) ? verificationProfiles : [],
    budgets: { ...budgets },
    workspacePolicy: policy,
  };
}

function normalizeStrings(values) {
  if (!Array.isArray(values)) return [];
  return values.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim());
}

module.exports = { buildTaskSpec, buildExecutionPolicy };
