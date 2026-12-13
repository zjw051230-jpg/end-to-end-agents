const { runVerification } = require("../verification/verifier");

function createVerificationTool({ workspaceRoot, baseCommit, profiles, logDir } = {}) {
  return function executeVerification(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => key !== "profileId")
      || typeof input.profileId !== "string" || !input.profileId) {
      return { ok: false, errorCode: "INVALID_ARGUMENTS", message: "run_verification accepts only a registered profileId" };
    }
    try {
      return runVerification({ workspaceRoot, baseCommit, profileId: input.profileId, profiles, logDir });
    } catch (error) {
      return { ok: false, errorCode: error.code || "VERIFICATION_FAILED", message: error.message || "Verification could not be run" };
    }
  };
}

module.exports = { createVerificationTool };
