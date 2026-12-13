# End-to-End Agents

End-to-End Agents is a local workbench for an end-to-end software delivery coding agent. It coordinates repository context, planning, code changes, verification, and delivery review through a web UI and API. The legacy Conduit workflow remains available.

## Local development

```bash
npm ci
cp .env.example .env
npm run dev
```

The API and Vite client start together. Use `npm run dev:api` or `npm run dev:web` to run one side. Set `TARGET_REPO_PATH` to choose the target repository; when omitted, the existing Conduit sample path is used. `CONDUIT_REPO_PATH` remains supported for compatibility. V1-02 will add a built-in sandbox.

Configure model access with `LLM_API_KEY`, `LLM_MODEL`, and `LLM_BASE_URL`. Existing `ARK_API_KEY`, `ARK_MODEL`, and `ARK_BASE_URL` values remain supported as fallbacks. `AGENT_MODE` defaults to `legacy` and also supports `autonomous`.

## Verification

```bash
npm test
npm run build
npm run smoke:full-flow
```

## Project layout

- `backend/src/`: API, task orchestration, repository context, and delivery logic.
- `backend/src/ai/skills/project/`: Conduit task definitions and references.
- `frontend/src/`: local workbench UI.
- `fixtures/`: workflow and competition fixtures used by tests.
- `scripts/`: end-to-end smoke tools.

Keep `.env`, `.env.local`, and everything under `key/` out of Git. Store credentials and local endpoint settings in `.env`.
