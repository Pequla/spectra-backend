# Spectra v2 — backend

Bun / Express 4 / TypeScript / TypeORM (parameterized SQL) / MySQL 8.
This is a single-instance backend; do not run multiple replicas of the workers or WebSocket broker.

## Setup

1. Import the previously delivered `spectra.sql` and `spectra-data.sql` into MySQL. Database: `spectra_v2`.
2. Optionally run `sql/device-token-index.sql` once to enforce unique address tokens and speed up lookups. It is not required for compatibility.
3. Set MySQL's default time zone to UTC (`default-time-zone = '+00:00'`) before deployment, since the schema has DATETIME defaults and the API serializes UTC timestamps.
4. `cp .env.example .env`, fill in database credentials and generate two different JWT secrets, e.g. `openssl rand -hex 48` twice.
5. For remote MySQL, configure `DATABASE_CA_FILE` with the trusted CA certificate and use a matching hostname. For a local DB, use `DATABASE_SOCKET_PATH` if appropriate. Do not enable untrusted RSA public-key retrieval.
6. `bun install`, `bun run type-check`, `bun run start` (port 5100 by default). Use `bun run dev` for development.

The backend listens on `127.0.0.1` by default and trusts loopback reverse proxies. For a separate Apache server, set `SERVER_HOST` and `TRUST_PROXY_ADDRESSES` to the appropriate bind address and exact trusted proxy IP/CIDR, and restrict access to the backend port. `TRUST_PROXY_HOPS` remains an optional legacy override. Apache must set or append `X-Forwarded-For`; strip untrusted incoming forwarded headers at the edge. `FRONTEND_ORIGIN` can allow a single separate frontend origin; same-origin deployment is recommended.

The database schema is authoritative; schema synchronization is disabled. SQL queries are parameterized and group restrictions are enforced by the backend. There is no administrator role or public group administration.

## Public device status

```bash
curl -H 'X-Token: DEVICE_TOKEN' https://spectra.example.com/api/public/device/status
```

Returns HTTP 200 and e.g.:

```json
{
  "status": "online",
  "online": true,
  "tracking": true,
  "lastReportAt": "2026-12-09T11:30:00.000Z",
  "checkedAt": "2026-12-09T11:30:15.000Z"
}
```

`online` is true, false, or null (`unknown`). An observation is fresh for `node.scan.interval + node.timeout` seconds. Only active nodes in the same group contribute. A positive fresh observation takes precedence over a negative one. Untracked, unreported, and stale devices are unknown. `lastReportAt` is the last observation timestamp or the stored historical timestamp, not a guarantee that the state is current. Invalid/ambiguous token, deleted address/network/group: HTTP 404. No JWT is required. Responses are non-cacheable. Do not put tokens in URLs or proxy logs. The endpoint is read-only. Authorized group users can rotate tokens using `POST /api/address/:id/token`; the old token stops working immediately. Existing tokens are preserved until rotated; new tokens are UUIDv4.

## REST endpoints

JWT bearer access token for all routes except login, refresh, public device status, node endpoints using `X-Token`, and Milestone webhook using `X-Hub-Signature-256`.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | /api/user/login | username, password |
| POST | /api/user/refresh | Bearer refresh token |
| PUT | /api/user/password | currentPassword, password; revokes old JWTs |
| GET | /api/group | assigned active groups |
| GET / POST | /api/network | list / create with name, range, groupId |
| GET / PUT / DELETE | /api/network/:id | get / rename / soft delete |
| GET | /api/network/:id/address | address list |
| GET / PUT | /api/address/:id | detail / editable metadata |
| POST | /api/address/:id/token | rotate integration token |
| GET / POST | /api/node | list / create with name, groupId |
| GET / PUT / DELETE | /api/node/:id | detail / rename / soft delete |
| POST | /api/node/:id/terminal | one-use 30-second WebSocket ticket |
| GET | /api/dashboard | current counters |
| GET | /api/alert | group alerts plus global CCTV alerts |
| GET | /api/traffic | analysis history |
| GET | /api/cctv | global CCTV inventory and events |

New network creation is IPv4 only, prefix /20–/30, aligned network address; usable hosts are preallocated. Exact duplicate CIDRs in the same group are rejected. Group and CIDR of a populated network, and group of an existing node, are immutable in this first version to prevent unsafe reassignment of address history. Delete/recreate where appropriate; plan a migration if history must be kept.

## Node contract (node app is the next deliverable)

All HTTP node endpoints use `X-Token: NODE_UUID`. Do not reuse a device integration token as a node token.

`GET /api/node/heartbeat` registers node activity and returns:

```json
{
  "nodeId": 1,
  "groupId": 1,
  "config": { "reportInterval": 60, "scanInterval": 300, "trafficEnabled": true, "trafficInterval": 60 },
  "addresses": [{ "addressId": 1, "value": "192.0.2.10", "mac": null, "wol": 0 }]
}
```

Intervals are seconds and reloaded on each request. The list contains tracked addresses across all active networks in the node's group. `POST /api/node/heartbeat` accepts `{ "report": [{ "addressId": 1, "alive": true, "mac": "aa:bb:cc:dd:ee:ff" }] }`; returns 204. The backend timestamps receipt; only group-owned tracked addresses are accepted. Reports can be batched (maximum 10,000 rows and 4 MB per HTTP request). A node should not report a host as offline merely because that subnet is unreachable by the node; omit observations that cannot be made reliably. MAC is optional. Wake-on-LAN is executed by the forthcoming node app, not by the backend.

`POST /api/node/traffic`:

```json
{
  "reportUuid": "26d2e207-0800-4a92-b781-5dfd6f2ee762",
  "startedAt": "2026-12-09T11:30:00Z",
  "endedAt": "2026-12-09T11:31:00Z",
  "interfaceName": "eth0",
  "packetCount": 2,
  "byteCount": 160,
  "payload": { "flows": [{ "srcIp": "192.0.2.10", "dstIp": "192.0.2.20", "dstPort": 443, "protocol": "TCP", "packets": 2, "bytes": 160 }] }
}
```

Use a new UUID per interval, and the same UUID when retrying that report. Only send aggregated metadata, no packet payloads. Exclude the node's own IP addresses during capture. This exclusion is a responsibility of the next node implementation; the current backend does not capture traffic. Raw reports are pruned after `traffic.retention.days`; pending analyses are protected from pruning until processed. Analysis summaries/statistics/raw AI responses survive raw report deletion. The first rule is a conservative multiple-destination-port heuristic, not a validated IDS. Ollama errors fall back to rules and are stored. Tune/validate the detection thresholds with real traffic before operational use.

### Terminal WebSocket contract

Proxy `/ws/node` and `/ws/terminal` with WebSocket upgrade support. Use WSS in production.

- Node connects outbound to `/ws/node`, then sends `{"token":"NODE_UUID"}` as its first JSON message. Backend replies `{"type":"authenticated"}`.
- Browser obtains a one-time ticket via authenticated `POST /api/node/:id/terminal`, connects to `/ws/terminal`, then sends `{"ticket":"...","access":"JWT"}`.
- Backend sends to node `{type:"open",sessionId,cols,rows}`; node creates a local PTY under a dedicated non-root account and responds `{type:"ready",sessionId}`. Node sends `{type:"output",sessionId,data}` for terminal output, `{type:"exit",sessionId}` when shell exits.
- Browser sends `{type:"input",data}` and `{type:"resize",cols,rows}`. Backend forwards with the validated `sessionId`. Backend sends `{type:"close",sessionId}` on disconnect/timeout/revocation.
- Browser receives `{type:"ready"}`, `{type:"output",data}`, `{type:"closed",reason}`.
- Payload cap: 64 KiB; chunk output below this limit. Node should kill all child PTYs on disconnect. No remote SSH forwarding, no transcript stored, TLS required at reverse proxy. Session metadata is stored. Active sessions are checked for group/user revocation and idle timeout every 15 seconds.

The old REST command polling node is intentionally incompatible with this protocol. Do not deploy over existing nodes before updating them.

## Milestone XProtect

`POST /api/cctv/webhook`, `X-Hub-Signature-256: sha256=<base64 HMAC-SHA256 of raw request body>` using `variable[cctv.webhook.token]` as the key. Native Milestone Event.EventHeader is normalized; the original body is stored. A signed normalized payload is also supported:

```json
{
  "eventId": "unique-event-id",
  "cameraId": "camera-guid",
  "cameraName": "Entrance",
  "eventType": "Camera disconnected",
  "status": "offline",
  "occurredAt": "2026-12-09T11:30:00Z"
}
```

All accepted JSON is stored; normalized camera IDs/status are used for the global inventory. Status must be online/offline/error/unknown. Unrecognized payloads are stored without inventing camera status. Native Milestone camera source FQID and event ID are parsed. Actual event names still require validation against live XProtect events; unrecognized names do not change camera state. API access is not necessary for this initial webhook integration, but an inventory API would be needed to discover cameras with no events. Rotate the webhook token from the earlier schema before exposing production.

## Dynamic settings

Update rows in `variable` directly with SQL. Example:

```sql
UPDATE variable SET value='http://192.0.2.10:11434' WHERE `key`='analysis.ollama.url';
UPDATE variable SET value='gemma3:4b' WHERE `key`='analysis.ollama.model';
UPDATE variable SET value='true' WHERE `key`='analysis.enabled';
```

Use an actual reachable, trusted private Ollama URL. Discord URL goes in `webhook.url`, enabled with `webhook.enabled=true`. The Discord queue retries temporary failures and disables mentions. Restrict access to the database because it contains integration credentials. All runtime variable values reload without backend restart; DB/JWT/listen settings remain `.env` configuration.

## Verification and deployment status

- Pure status logic unit tests: `node --experimental-strip-types --test tests/device-status.test.ts` (Node 22) or adapt to Bun's test runner. Five passing tests in the generation environment.
- TypeScript source syntax and Vue script blocks were parsed with a locally available TypeScript compiler; actual dependency-resolved type checking, Vite build, MySQL integration, Ollama/Discord/XProtect and WSS end-to-end tests require the deployment environment. Bun and npm dependency access were unavailable during generation.
- Deploy first against a separate test database. Check cross-group access rejection, user deactivation, invalid/deleted/rotated device token, fresh and stale observations, retention, webhooks and terminal with the updated node before production use.
