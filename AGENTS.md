# end-to-end-agents — Project Agent Contract

## Core Engineering Rules
- Follow the `feat/v1-agent-core` integration baseline and strict atomic task boundaries.
- Never inspect, print, log, or commit `.env`, `.env.local`, or anything under `key/`.
- Never modify files outside the assigned `Allowed Write Scope`.
- Never execute LLM-generated arbitrary shell strings; verification runs only through Host-registered profiles.
- Never mutate or hard-reset a user's original target repository outside an isolated per-run workspace.
- Keep existing legacy Conduit workflow (`legacy` mode) and `algorithm_competition` workflow tests passing unless an atomic task explicitly updates them.
- Originality rule: write all implementation cleanly from scratch for this repository; never copy external source code.

## Verification Defaults
- Run `npm test` and `npm run build` as baseline verification.
- Prefer fast targeted `npx vitest run <test-file>` during iteration, then full `npm test` before finishing.
