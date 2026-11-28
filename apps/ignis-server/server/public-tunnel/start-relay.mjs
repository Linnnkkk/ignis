import { readFile } from 'node:fs/promises';
import { createManagedPublicRelay, createPublicTunnelRelay } from './relay.mjs';

async function main() {
  const {
    VITREUS_RELAY_ORIGIN: publicOrigin,
    VITREUS_RELAY_CERT_FILE: certificateFile,
    VITREUS_RELAY_KEY_FILE: keyFile,
    VITREUS_RELAY_CREDENTIAL_FILE: credentialFile,
    VITREUS_RELAY_HOST: host = '0.0.0.0',
    VITREUS_RELAY_PORT: portOverride,
  } = process.env;
  const managed = process.env.VITREUS_RELAY_MANAGED === '1';
  if (!publicOrigin || !certificateFile || !keyFile || (managed ? credentialFile : !credentialFile)) {
    throw new Error('Set the relay origin and TLS files, and choose either managed mode or a credential file');
  }
  const port = Number(portOverride ?? (new URL(publicOrigin).port || 443));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid relay port');
  const [cert, key] = await Promise.all([readFile(certificateFile), readFile(keyFile)]);
  const options = { publicOrigin, tls: { cert, key } };
  const server = managed ? createManagedPublicRelay(options) : createPublicTunnelRelay({
    ...options, credential: (await readFile(credentialFile, 'utf8')).trim(),
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const stop = () => {
    server.closeTunnel();
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(`Vitreus relay available at ${new URL(publicOrigin).origin}`);
}

main().catch((error) => {
  console.error(`Vitreus relay could not start: ${error.message}`);
  process.exitCode = 1;
});
