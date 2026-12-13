const { URL } = require('node:url');
const { createJsonStore } = require('./storage/jsonStore');
const { createIssueService } = require('./services/issueService');
const { createProjectService } = require('./services/projectService');
const { handleIssueRoute } = require('./routes/issues');
const { handleProjectRoute } = require('./routes/projects');

function createApp(options = {}) {
  const store = options.store || createJsonStore({ dataFile: options.dataFile, seedFile: options.seedFile });
  const services = {
    issues: createIssueService(store, options.issueServiceOptions),
    projects: createProjectService(store),
  };

  async function invoke({ method = 'GET', url = '/', body, headers = {} }) {
    let parsedUrl;
    try {
      parsedUrl = new URL(url, 'http://patchboard.local');
    } catch {
      return response(400, { error: { code: 'BAD_URL', message: 'Request URL is invalid.' } });
    }
    if (!parsedUrl.pathname.startsWith('/api/')) {
      return response(404, { error: { code: 'NOT_FOUND', message: 'API route was not found.' } });
    }
    if (body !== undefined && body !== null && !isJsonContentType(headers)) {
      return response(415, { error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send JSON request bodies.' } });
    }

    const segments = parsedUrl.pathname.split('/').filter(Boolean).map(safelyDecode);
    if (segments.includes(null)) {
      return response(400, { error: { code: 'BAD_PATH', message: 'Path contains invalid encoding.' } });
    }
    try {
      const request = { method: String(method).toUpperCase(), segments, query: parsedUrl.searchParams, body };
      const result = handleIssueRoute({ ...request, services })
        || handleProjectRoute({ ...request, services });
      return result ? response(result.statusCode, result.body) : response(404, {
        error: { code: 'NOT_FOUND', message: 'API route was not found.' },
      });
    } catch (error) {
      return response(500, { error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } });
    }
  }

  async function handleRequest(req, res) {
    let body;
    try {
      body = await readRequestBody(req);
    } catch (error) {
      const result = response(error.statusCode || 400, {
        error: { code: error.code || 'INVALID_JSON', message: error.message },
      });
      return writeResponse(res, result);
    }
    const result = await invoke({ method: req.method, url: req.url, body, headers: req.headers });
    return writeResponse(res, result);
  }

  return { handleRequest, invoke, services, store };
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body,
  };
}

function writeResponse(res, result) {
  res.writeHead(result.statusCode, result.headers);
  res.end(JSON.stringify(result.body));
}

function isJsonContentType(headers) {
  const value = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'content-type');
  return !value || value[1].toLowerCase().includes('application/json');
}

function safelyDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

async function readRequestBody(req) {
  if (['GET', 'HEAD'].includes(String(req.method).toUpperCase())) return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      const error = new Error('Request body exceeds 1 MB.');
      error.statusCode = 413;
      error.code = 'BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Request body must be valid JSON.');
    error.code = 'INVALID_JSON';
    throw error;
  }
}

module.exports = { createApp, readRequestBody };
