import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Agent, request, ServerResponse, STATUS_CODES } from 'node:http';
import { createServer } from 'node:https';
import {
  checkCredential, keepControlAlive, maxTunnelStreams, parseOrigin, socketOptions, tunnelPath, tunnelStream, WebSocketServer,
} from './transport.mjs';

const hopHeaders = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function forwardedHeaders(message) {
  const headers = { ...message.headers };
  const connectionTokens = (headers.connection ?? '').split(',');
  for (const name of [...hopHeaders, ...connectionTokens]) {
    delete headers[name.trim().toLowerCase()];
  }
  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('x-vitreus-tunnel-')) {
      delete headers[name];
    }
  }
  return headers;
}

function visitorHeaders(message) {
  const headers = forwardedHeaders(message);
  headers['cache-control'] = 'private, no-store';
  return headers;
}

function rejectUpgrade(socket, status) {
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n` +
    'Content-Length: 0\r\nCache-Control: private, no-store\r\n\r\n');
}

export function createPublicTunnelRelay({ publicOrigin, credential, tls, maxStreams = 16, attachTimeoutMs = 5000 }) {
  const origin = parseOrigin(publicOrigin, ['https:']);
  checkCredential(credential);
  if (!Number.isSafeInteger(maxStreams) || maxStreams < 1 || maxStreams > maxTunnelStreams ||
      !Number.isSafeInteger(attachTimeoutMs) || attachTimeoutMs < 1 || attachTimeoutMs > 60_000) {
    throw new RangeError('Invalid tunnel capacity or attachment timeout');
  }

  const expectedAuthorization = Buffer.from(`Bearer ${credential}`);
  const websocket = new WebSocketServer({ ...socketOptions, noServer: true });
  const waiting = new Map();
  const active = new Set();
  let control;
  let closed = false;

  const server = createServer(tls, (incoming, outgoing) => {
    if (incoming.url === tunnelPath) {
      sendError(outgoing, 404);
      return;
    }
    forward(incoming, outgoing);
  });

  server.on('upgrade', (incoming, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!matchesHost(incoming)) {
      rejectUpgrade(socket, 421);
    } else if (incoming.url === tunnelPath) {
      acceptConnector(incoming, socket, head);
    } else if (incoming.headers.upgrade?.toLowerCase() === 'websocket') {
      socket.pause();
      const outgoing = new ServerResponse(incoming);
      outgoing.assignSocket(socket);
      outgoing.shouldKeepAlive = false;
      outgoing.once('finish', () => socket.end());
      forward(incoming, outgoing, { socket, head });
    } else {
      rejectUpgrade(socket, 400);
    }
  });

  // HTTPS server.close() does not close its upgraded WebSocket connections.
  server.closeTunnel = () => {
    closed = true;
    control?.terminate();
    for (const entry of active) entry.fail(503);
    for (const socket of websocket.clients) socket.terminate();
    websocket.close();
  };
  return server;

  function matchesHost(incoming) {
    return incoming.headers.host?.toLowerCase() === origin.host.toLowerCase();
  }

  function acceptConnector(incoming, socket, head) {
    const authorization = incoming.headers.authorization;
    const ticket = incoming.headers['x-vitreus-tunnel-ticket'];
    const entry = waiting.get(ticket);
    if (closed) return rejectUpgrade(socket, 503);
    if (!authorization || Buffer.byteLength(authorization) !== expectedAuthorization.length ||
        !timingSafeEqual(Buffer.from(authorization), expectedAuthorization)) {
      return rejectUpgrade(socket, 401);
    }
    if (ticket !== undefined && (!entry || entry.control !== control)) return rejectUpgrade(socket, 404);
    if (ticket === undefined && control) return rejectUpgrade(socket, 409);

    websocket.handleUpgrade(incoming, socket, head, (channel) => {
      if (entry) {
        waiting.delete(ticket);
        entry.start(channel);
      } else {
        control = channel;
        keepControlAlive(channel);
        channel.on('error', () => channel.terminate());
        channel.on('message', () => channel.terminate());
        channel.once('close', () => {
          control = undefined;
          for (const entry of active) entry.fail(502);
        });
        channel.send('ready');
      }
    });
  }

  function sendError(outgoing, status) {
    outgoing.writeHead(status, { 'Cache-Control': 'private, no-store', Connection: 'close' });
    outgoing.end();
  }

  function forward(incoming, outgoing, upgrade) {
    if (!matchesHost(incoming)) return sendError(outgoing, 421);
    if (!incoming.url.startsWith('/') || incoming.url.startsWith('//')) return sendError(outgoing, 400);
    if (closed || !control || active.size >= maxStreams) return sendError(outgoing, 503);

    const ticket = randomBytes(16).toString('hex');
    const entry = { control, start, fail };
    active.add(entry);
    waiting.set(ticket, entry);
    const timer = setTimeout(() => fail(504), attachTimeoutMs);
    let upstream;
    let tunnel;
    let upgraded = false;

    incoming.on('error', dispose);
    outgoing.on('error', dispose);
    outgoing.once('finish', dispose);
    (upgrade?.socket ?? outgoing).once('close', dispose);
    control.send(ticket, (error) => {
      if (error) fail(502);
    });

    function dispose() {
      if (!active.delete(entry)) return;
      waiting.delete(ticket);
      clearTimeout(timer);
      incoming.unpipe(upstream);
      upstream?.destroy();
      tunnel?.destroy();
      if (upgraded) upgrade.socket.destroy();
    }

    function fail(status) {
      if (!active.has(entry)) return;
      dispose();
      if (!upgraded && !outgoing.destroyed) {
        if (outgoing.headersSent) outgoing.destroy();
        else sendError(outgoing, status);
      }
    }

    function start(channel) {
      clearTimeout(timer);
      tunnel = tunnelStream(channel);
      tunnel.on('error', () => fail(502));
      const agent = new Agent({ keepAlive: false });
      agent.createConnection = () => tunnel;
      const headers = forwardedHeaders(incoming);
      headers.host = origin.host;
      headers['x-vitreus-tunnel-client-ip'] = incoming.socket.remoteAddress;
      if (upgrade) {
        delete headers['content-length'];
        headers.connection = 'Upgrade';
        headers.upgrade = 'websocket';
      }
      upstream = request({ agent, method: incoming.method, path: incoming.url, headers });
      upstream.on('error', () => fail(502));
      upstream.once('response', (response) => {
        response.on('error', () => fail(502));
        outgoing.writeHead(response.statusCode, visitorHeaders(response));
        response.pipe(outgoing);
        // An upgraded visitor socket is no longer managed by the HTTPS parser.
        if (upgrade) outgoing.flushHeaders();
      });
      if (upgrade) {
        upstream.once('upgrade', (response, socket, head) => {
          if (response.headers.upgrade?.toLowerCase() !== 'websocket') return fail(502);
          upgraded = true;
          const headers = { ...visitorHeaders(response), connection: 'Upgrade', upgrade: 'websocket' };
          upgrade.socket.write('HTTP/1.1 101 Switching Protocols\r\n');
          for (const [name, value] of Object.entries(headers)) {
            for (const line of [].concat(value)) upgrade.socket.write(`${name}: ${line}\r\n`);
          }
          upgrade.socket.write('\r\n');
          if (head.length) upgrade.socket.write(head);
          if (upgrade.head.length) socket.write(upgrade.head);
          socket.once('close', dispose);
          upgrade.socket.pipe(socket).pipe(upgrade.socket);
        });
        upstream.end();
      } else {
        if (incoming.headers['transfer-encoding'] && headers['content-length'] === undefined) {
          upstream.useChunkedEncodingByDefault = true;
        }
        incoming.pipe(upstream);
      }
    }
  }
}
