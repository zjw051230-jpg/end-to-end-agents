# Patchboard

Patchboard is a small team workboard built with Node.js built-ins and browser-native JavaScript. Its source is separated into domain validation and entities, a file-backed JSON store, project and issue services, and thin REST route handlers. The browser UI consumes the same JSON API.

Run `npm start` from this directory to serve the application at `http://localhost:3000`. The first run copies `data/seed.json` to `data/patchboard.json`; the seed remains unchanged.

## API

- `GET /api/projects` — list projects.
- `GET /api/projects/:id` — read one project.
- `GET /api/projects/:id/stats` — issue totals grouped by status.
- `GET /api/issues?q=&projectId=&status=&assignee=&includeArchived=` — filter issues; the response is `{ items, total }`.
- `GET /api/issues/:id` — read one issue.
- `POST /api/issues` — create an issue.
- `PATCH /api/issues/:id` — update issue fields.
- `POST /api/issues/:id/archive` — archive by default; pass `{ "archived": false }` to restore.

Run `npm test` for the fast built-in `node:test` suite. API tests call the application in process, so they do not need an available TCP port.
