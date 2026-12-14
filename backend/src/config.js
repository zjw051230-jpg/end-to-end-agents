const path = require("node:path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const projectRoot = path.resolve(__dirname, "../..");

function getConfig(env = process.env) {
  const targetRepoPath = path.resolve(projectRoot, env.TARGET_REPO_PATH || env.CONDUIT_REPO_PATH || "../conduit-realworld-example-app");
  const apiKey = env.LLM_API_KEY || env.ARK_API_KEY || "";
  const model = env.LLM_MODEL || env.ARK_MODEL || "";
  const baseUrl = env.LLM_BASE_URL || env.ARK_BASE_URL || "https://api.minimaxi.com/v1";
  const provider = env.LLM_API_KEY || env.LLM_MODEL || env.LLM_BASE_URL ? "llm" : (env.ARK_API_KEY || env.ARK_MODEL || env.ARK_BASE_URL ? "ark" : "minimax");

  return {
    port: Number(env.PORT || 4000),
    projectRoot,
    targetRepoPath,
    conduitRepoPath: targetRepoPath,
    targetRepoExplicit: Boolean(env.TARGET_REPO_PATH || env.CONDUIT_REPO_PATH),
    llm: { apiKey, model, baseUrl, provider },
    ark: { apiKey, model, baseUrl },
    agentMode: String(env.AGENT_MODE || "autonomous").toLowerCase(),
  };
}

module.exports = { getConfig };
