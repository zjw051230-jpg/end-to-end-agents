const path = require("node:path");
const { getConfig } = require("./config");

describe("getConfig", () => {
  it("prefers LLM and target variables over legacy variables", () => {
    const config = getConfig({
      LLM_API_KEY: "new-key", ARK_API_KEY: "old-key",
      LLM_MODEL: "new-model", ARK_MODEL: "old-model",
      LLM_BASE_URL: "https://new.example/v1", ARK_BASE_URL: "https://old.example/v1",
      TARGET_REPO_PATH: "../target", CONDUIT_REPO_PATH: "../legacy",
      AGENT_MODE: "AUTONOMOUS",
    });

    expect(config.llm).toEqual({ apiKey: "new-key", model: "new-model", baseUrl: "https://new.example/v1", provider: "llm" });
    expect(config.ark).toEqual({ apiKey: "new-key", model: "new-model", baseUrl: "https://new.example/v1" });
    expect(config.targetRepoPath).toBe(path.resolve(config.projectRoot, "../target"));
    expect(config.conduitRepoPath).toBe(config.targetRepoPath);
    expect(config.targetRepoExplicit).toBe(true);
    expect(config.targetRepoSource).toBe("target");
    expect(config.agentMode).toBe("autonomous");
  });

  it("supports legacy variables and reports implicit defaults", () => {
    const config = getConfig({ ARK_API_KEY: "legacy-key", ARK_MODEL: "legacy-model", CONDUIT_REPO_PATH: "../legacy" });

    expect(config.llm).toEqual({ apiKey: "legacy-key", model: "legacy-model", baseUrl: "https://api.minimaxi.com/v1", provider: "ark" });
    expect(config.targetRepoPath).toBe(path.resolve(config.projectRoot, "../legacy"));
    expect(config.targetRepoExplicit).toBe(true);
    expect(config.targetRepoSource).toBe("legacy");
    expect(config.autonomousTargetExplicit).toBe(false);
  });

  it("uses defaults when no target or LLM settings are supplied", () => {
    const config = getConfig({});

    expect(config.targetRepoPath).toBe(path.resolve(config.projectRoot, "../conduit-realworld-example-app"));
    expect(config.targetRepoExplicit).toBe(false);
    expect(config.targetRepoSource).toBe("default");
    expect(config.llm).toEqual({ apiKey: "", model: "", baseUrl: "https://api.minimaxi.com/v1", provider: "minimax" });
    expect(config.agentMode).toBe("autonomous");
    expect(getConfig({ AGENT_MODE: "legacy" }).agentMode).toBe("legacy");
  });
});
