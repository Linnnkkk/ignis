import { connect } from 'node:net';
import {
  checkCredential, keepControlAlive, maxTunnelStreams, parseOrigin, socketOptions, tunnelPath, tunnelStream, WebSocket,
} from './transport.mjs';

// Start with the provisioned TLS relay and a dedicated HTTP ingress on this device.
// Callers may await closed and decide whether to reconnect.
export async function connectPublicTunnel({ relayUrl, credential, localOrigin, ca, lookup, signal }) {
  signal?.throwIfAborted();
  checkCredential(credential);
  const relay = parseOrigin(relayUrl, ['https:', 'wss:']);
  relay.protocol = 'wss:';
  relay.pathname = tunnelPath;
  const origin = parseOrigin(localOrigin, ['http:']);
  if (!['127.0.0.1', '[::1]'].includes(origin.hostname) || !origin.port) {
    throw new TypeError('Expected a dedicated HTTP loopback ingress with an explicit port');
  }
  const host = origin.hostname === '[::1]' ? '::1' : origin.hostname;
  const options = {
    ...socketOptions,
    ca,
    lookup,
    rejectUnauthorized: true,
    handshakeTimeout: 10_000,
    headers: { Authorization: `Bearer ${credential}` },
  };

  const channels = new Set();
  const control = new WebSocket(relay, options);
  const close = () => {
    control.terminate();
    for (const channel of channels) channel.terminate();
  };
  const closed = new Promise((resolve) => control.once('close', () => {
    signal?.removeEventListener('abort', close);
    close();
    resolve();
  }));
  signal?.addEventListener('abort', close, { once: true });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(close, 10_000);
    closed.then(() => {
      clearTimeout(timer);
      reject(signal?.aborted ? signal.reason : new Error('Connector registration closed'));
    });
    control.on('error', (error) => reject(signal?.aborted ? signal.reason : error));
    let registered = false;
    control.on('message', (message, binary) => {
      if (control.readyState !== WebSocket.OPEN) return;
      const value = message.toString();
      if (!registered && !binary && value === 'ready') {
        registered = true;
        keepControlAlive(control);
        clearTimeout(timer);
        resolve();
      } else if (registered && !binary && /^[a-f0-9]{32}$/.test(value) &&
          channels.size < maxTunnelStreams * 2) {
        attach(value);
      } else {
        close();
      }
    });
  });

  return { close, closed };

  function attach(ticket) {
    const channel = new WebSocket(relay, {
      ...options,
      headers: { ...options.headers, 'X-Vitreus-Tunnel-Ticket': ticket },
    });
    channels.add(channel);
    channel.on('error', () => channel.terminate());
    channel.once('close', () => channels.delete(channel));
    channel.once('open', () => {
      const tunnel = tunnelStream(channel);
      const local = connect({ port: Number(origin.port), host, allowHalfOpen: true });
      local.on('error', () => tunnel.destroy());
      tunnel.on('error', () => local.destroy());
      local.on('close', () => {
        if (!local.readableEnded || !local.writableFinished) tunnel.destroy();
      });
      tunnel.on('close', () => {
        if (!tunnel.readableEnded || !tunnel.writableFinished) local.destroy();
      });
      tunnel.pipe(local).pipe(tunnel);
    });
  }
}
