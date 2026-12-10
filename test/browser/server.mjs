import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const port = 4179;
const connections = new Map();
const httpServer = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);

  if (url.pathname === '/health') {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');

    return;
  }

  if (url.pathname === '/stats') {
    const runId = url.searchParams.get('runId') ?? '';

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ connections: connections.get(runId) ?? 0 }));

    return;
  }

  const relativePath = url.pathname === '/' ? '/test/browser/fixture.html' : url.pathname;
  const filePath = resolve(root, `.${decodeURIComponent(relativePath)}`);

  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    response.writeHead(403).end();

    return;
  }

  try {
    const fileStat = await stat(filePath);

    if (!fileStat.isFile()) {
      response.writeHead(404).end();

      return;
    }

    const body = await readFile(filePath);
    const contentType =
      extname(filePath) === '.html'
        ? 'text/html; charset=utf-8'
        : extname(filePath) === '.js'
          ? 'text/javascript; charset=utf-8'
          : 'application/octet-stream';

    response.writeHead(200, { 'content-type': contentType }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});

const websocketServer = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);

  if (url.pathname !== '/ws') {
    socket.destroy();

    return;
  }

  websocketServer.handleUpgrade(request, socket, head, (websocket) => {
    websocketServer.emit('connection', websocket, request);
  });
});

websocketServer.on('connection', (websocket, request) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
  const runId = url.searchParams.get('runId') ?? '';
  const scenario = url.searchParams.get('scenario') ?? '';
  const count = (connections.get(runId) ?? 0) + 1;

  connections.set(runId, count);

  if (scenario === 'reconnect') {
    websocket.send(JSON.stringify({ value: count }));

    if (count === 1) {
      // Close only after the browser has received and acknowledged the first
      // message. This makes the reconnect boundary deterministic across engines.
      websocket.on('message', (data) => {
        let message;

        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }

        if (message.type === 'ack' && message.value === 1) {
          websocket.terminate();
        }
      });
    }
  } else if (scenario === 'overflow') {
    websocket.send(JSON.stringify({ value: 1 }));
    websocket.send(JSON.stringify({ value: 2 }));
  }

  websocket.on('error', () => undefined);
});

httpServer.listen(port, '127.0.0.1');
