import { Duplex } from 'node:stream';

export { WebSocket, WebSocketServer } from 'ws';
export const tunnelPath = '/__vitreus_tunnel';
export const maxTunnelStreams = 32;
const frameSize = 16 * 1024;

export const socketOptions = {
  maxPayload: frameSize,
  perMessageDeflate: false,
  allowSynchronousEvents: false,
};

export function checkCredential(credential) {
  if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(credential)) {
    throw new TypeError('Expected a base64url connector credential of at least 43 characters');
  }
}

export function parseOrigin(input, protocols) {
  const url = new URL(input);
  if (!protocols.includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('Expected a bare tunnel origin');
  }
  return url;
}

export function keepControlAlive(socket) {
  let awaitingPong = false;
  const timer = setInterval(() => {
    if (awaitingPong) {
      socket.terminate();
      return;
    }
    awaitingPong = true;
    socket.ping();
  }, 15_000);
  timer.unref();
  socket.on('pong', () => { awaitingPong = false; });
  socket.once('close', () => clearInterval(timer));
}

// One binary WebSocket message carries a chunk. An empty message half-closes
// the byte stream, so HTTP and upgraded sockets can drain in either direction.
export function tunnelStream(ws) {
  let remoteEnded = false;
  const stream = new Duplex({
    highWaterMark: frameSize,
    read() {
      ws.resume();
    },
    write(chunk, encoding, callback) {
      let offset = 0;
      function sendNext(error) {
        if (error || offset === chunk.length || stream.destroyed) {
          callback(error);
          return;
        }
        const end = Math.min(offset + frameSize, chunk.length);
        const frame = chunk.subarray(offset, end);
        offset = end;
        ws.send(frame, sendNext);
      }
      sendNext();
    },
    final(callback) {
      ws.send(Buffer.alloc(0), callback);
    },
    destroy(error, callback) {
      if (!error && stream.readableEnded && stream.writableFinished) ws.close();
      else ws.terminate();
      callback(error);
    },
  });

  ws.pause();
  ws.on('message', (chunk, binary) => {
    if (!binary || remoteEnded) {
      stream.destroy(new Error('Invalid tunnel frame'));
    } else if (chunk.length === 0) {
      remoteEnded = true;
      stream.push(null);
    } else if (!stream.push(chunk)) {
      ws.pause();
    }
  });
  ws.on('error', (error) => stream.destroy(error));
  ws.on('close', () => stream.destroy());
  return stream;
}
