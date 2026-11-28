# Ignis Server

The self-hosted Docker variant of Ignis. For the project overview and feature list, see the [root README](../../README.md).

Setup, configuration, and operations documentation is at **[ignis.thiefling.com/docs](https://ignis.thiefling.com/docs/)**:

- [Deploy with Docker](https://ignis.thiefling.com/docs/server/deploy/)
- [Environment variables](https://ignis.thiefling.com/docs/server/environment/)
- [Updating](https://ignis.thiefling.com/docs/server/updating/)
- [Remote access](https://ignis.thiefling.com/docs/security/remote-access/) and [Authentication](https://ignis.thiefling.com/docs/security/authentication/)
- [Settings](https://ignis.thiefling.com/docs/using/settings/) and [Hardening](https://ignis.thiefling.com/docs/security/hardening/)

To build the image from source, run `docker compose up` against the [`docker-compose.yml`](docker-compose.yml) in this directory.

## Vitreus public relay

A relay serves one Vitreus device at a configured HTTPS origin. Run the relay on a host that can accept incoming HTTPS and WebSocket connections. Use a publicly trusted certificate that covers the origin and keep the private key and connector credential readable only by the relay account.

From a checkout with the Ignis runtime dependencies available, generate a connector credential and start the relay:

```bash
umask 077
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' > ./vitreus-relay.credential

VITREUS_RELAY_ORIGIN=https://relay.example.com:8443 \
VITREUS_RELAY_CERT_FILE=/path/to/fullchain.pem \
VITREUS_RELAY_KEY_FILE=/path/to/privkey.pem \
VITREUS_RELAY_CREDENTIAL_FILE=./vitreus-relay.credential \
node apps/ignis-server/server/public-tunnel/start-relay.mjs
```

For a single-device deployment, set `VITREUS_PUBLIC_RELAY_URL` and `VITREUS_PUBLIC_RELAY_CREDENTIAL` in the runtime, or provision a `public-relay.json` file with `relayUrl` and `credential` string fields in the embedded Ignis data directory (`files/ignis-data` in the Vitreus app sandbox). Protect the file with the app account's private permissions. The device reads the file when enabling Public Access, so the connector credential can be rotated without rebuilding the HAP. In Vitreus, start Server Mode and select Public Access to get the HTTPS link. Share the link with visitors. They sign in with the Server Mode username and password. Closing Public Access or stopping Server Mode disconnects the device and makes the link return `503` until the device reconnects.

For managed access, set `VITREUS_RELAY_MANAGED=1` in place of `VITREUS_RELAY_CREDENTIAL_FILE`. Use a DNS origin such as `https://relay.example.com`. Both `relay.example.com` and `*.relay.example.com` must point to the relay, and the certificate must cover both names. Set `VITREUS_PUBLIC_RELAY_PROVIDER` to the HTTPS origin when building the embedded runtime with `node build-ohos.js`. The app generates its connector credential in memory and requests a device-specific HTTPS address on first enable. A device can reuse its address while the allocation exists. Disconnected allocations expire after two minutes, and the service limits active allocations to three per source IP and 32 total. Visitors continue to use the Server Mode credentials.

TLS terminates at the relay, which can read forwarded traffic. Use a relay you trust. Restart the relay after renewing its certificate so it loads the updated certificate files.
