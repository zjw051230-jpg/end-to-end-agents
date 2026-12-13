const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const { createApp } = require('./app');

const PUBLIC_DIRECTORY = path.resolve(__dirname, '../public');
const CONTENT_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
});

function createServer(options = {}) {
  const app = options.app || createApp({ dataFile: options.dataFile, seedFile: options.seedFile });
  return http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://patchboard.local').pathname;
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    if (pathname.startsWith('/api/')) {
      await app.handleRequest(req, res);
      return;
    }
    serveStatic(pathname, res);
  });
}

function serveStatic(pathname, res) {
  let requestedPath;
  try {
    requestedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }
  const relativePath = requestedPath === '/' ? 'index.html' : requestedPath.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIRECTORY, relativePath);
  if (filePath !== PUBLIC_DIRECTORY && !filePath.startsWith(`${PUBLIC_DIRECTORY}${path.sep}`)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

function startServer(options = {}) {
  const server = createServer(options);
  const port = options.port === undefined ? Number(process.env.PORT || 3000) : options.port;
  const host = options.host || '127.0.0.1';
  server.listen(port, host, () => {
    process.stdout.write(`Patchboard listening at http://${host}:${server.address().port}\n`);
  });
  return server;
}

if (require.main === module) startServer();

module.exports = { createServer, serveStatic, startServer };
