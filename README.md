# End-to-End Agents

End-to-End Agents is a local autonomous software delivery coding agent workbench. It coordinates repository exploration, planning with human approval gates, syntax-guarded atomic code edits, sandboxed verification, structured failure repair, delivery review, and durable multi-turn follow-up runs through a Codex-style web UI and event-sourced runtime.

> Full system architecture, core strategies, security boundaries, API reference, and module map: **[docs/SYSTEM_ARCHITECTURE.md](docs/SYSTEM_ARCHITECTURE.md)**

## Local development

```bash
npm ci
cp .env.example .env
npm run dev
```

The API (`backend/src/server.js`) and Vite client (`frontend/`) start together. Use `npm run dev:api` or `npm run dev:web` to run one side, or run `npm run build && npm start` to serve the production bundle on a single port (`PORT`, default `3001`).

- **Target repository**: defaults to the built-in 25-file Patchboard sandbox (`fixtures/patchboard/`). Set `TARGET_REPO_PATH` to target an external repository (`CONDUIT_REPO_PATH` remains supported for compatibility).
- **Model configuration**: set `LLM_API_KEY`, `LLM_MODEL`, and `LLM_BASE_URL` in `.env` (`ARK_*` fallbacks remain supported).
- **Interactive case replay**: select any built-in case under `典型案例` in the workbench composer and click `模拟执行` to replay an end-to-end delivery timeline in an isolated client-side sandbox.

## Verification

```bash
npm test
npm run build
npm run smoke:full-flow
```

## Project layout

- `docs/SYSTEM_ARCHITECTURE.md`: complete system logic, engineering strategies, security design, and module map.
- `backend/src/`: Express API, durable event-sourced runtime, autonomous coding loop, context engineering, edit/verification/delivery engines, and evaluation harness.
- `frontend/src/`: Codex-style workbench UI, Diff review drawer, trace waterfall panel, evaluation dashboard, voice input, and sandboxed case replay.
- `fixtures/patchboard/`: built-in 25-file full-stack test repository (35 baseline `node:test` tests).
- `fixtures/coding-eval/`: hidden acceptance suites (`T01`–`T08`) for reproducible evaluation and ablation runs.
- `scripts/`: end-to-end smoke scripts (`smokeAgent.js`, `smokeFullFlow.js`).

Keep `.env`, `.env.local`, and everything under `key/` out of Git. Store credentials and local endpoint settings only in local `.env`.
