const { runVerification, runVerificationAsync } = require("../verification/verifier");

function createVerificationTool({ workspaceRoot, baseCommit, profiles, logDir } = {}) {
  function validateInput(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => key !== "profileId")
      || typeof input.profileId !== "string" || !input.profileId) return false;
    return true;
  }

  function executeVerification(input = {}) {
    if (!validateInput(input)) return invalidArguments();
    try {
      return runVerification({ workspaceRoot, baseCommit, profileId: input.profileId, profiles, logDir });
    } catch (error) {
      return { ok: false, errorCode: error.code || "VERIFICATION_FAILED", message: error.message || "Verification could not be run" };
    }
  }

  executeVerification.async = async function executeVerificationAsync(input = {}, { signal } = {}) {
    if (!validateInput(input)) return invalidArguments();
    try {
      return await runVerificationAsync({ workspaceRoot, baseCommit, profileId: input.profileId, profiles, logDir, signal });
    } catch (error) {
      if (error?.code === "RUN_CANCELLED" || signal?.aborted) throw error;
      return { ok: false, errorCode: error.code || "VERIFICATION_FAILED", message: error.message || "Verification could not be run" };
    }
  };

  return executeVerification;
}

function invalidArguments() {
  return { ok: false, errorCode: "INVALID_ARGUMENTS", message: "run_verification accepts only a registered profileId" };
}

module.exports = { createVerificationTool };
