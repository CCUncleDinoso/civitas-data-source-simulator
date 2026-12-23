# CIVITAS demo data generator

Publishes believable fake sensor data so a freshly installed use case shows something
instead of an empty screen.

**Status:** proof of concept. The service works end to end against a broker; it is not
yet wired to the marketplace and not yet packaged for deployment.

## The one design rule

The generator emits **the use case's own data format**, exactly as a real device would:

```json
{ "counterId": "counter-001", "timestamp": "2026-07-31T12:58:51.343Z",
  "vehicleCount": 138, "avgSpeedKmh": 29.5, "direction": "inbound",
  "location": { "lat": 49.79, "lon": 9.93 } }
```

It does **not** emit SensorThings. Translating a device's format into SensorThings is
the pipeline's job (a `mapping` node), not the generator's. Keeping that boundary is
what makes a real sensor a drop-in replacement: point the device at the same topic and
delete the simulation — nothing else changes.

Consequence worth knowing: a pipeline **without** a mapping node runs in passthrough
mode and only accepts SensorThings, so it will ignore these messages. Mapped mode has
not been verified live yet — see `open-urban-apps-meta-planning/docs/exploration/
2026-07-28-demo-data-simulator-design.md`.

## Run

Start the broker, then the generator:

```bash
docker compose up -d
corepack pnpm install
corepack pnpm dev
```

Copy `.env.example` to `.env` first, so SQL simulations have somewhere to write;
`pnpm dev` and `pnpm start` load it automatically.

The generator listens on `:4300` (`PORT` to change it). The broker listens on
`localhost:1884` from your machine, and on `civitas-mosquitto:1883` from inside the
platform network — which is the address the marketplace writes into a demo install's
datasource, so NiFi finds it without any extra configuration.

## Authentication

The control API verifies a Keycloak token on every request, the same way the
platform's own backend does: the token itself is checked, rather than trusting a
header a gateway claims to have set.

It fails closed. The service refuses to start unless it is told either which
realm to trust (`AUTH_ISSUER_URL`) or, explicitly, that checking is off
(`SIMULATOR_AUTH_DISABLED=1`). The failure this prevents is a deployment that
accepts every caller because one variable was forgotten. Liveness stays open,
since probes carry no token.

`AUTH_REQUIRED_ROLE` additionally demands a realm or client role, once one
exists in the realm.

The marketplace sends a token too, as of 2026-09-14. It forwards the token of
whoever clicked rather than an identity of its own, because every one of its
calls happens inside an action that already required a session. So the simulator
records the person who acted, not a shared robot.

## The database

SQL simulations write rows into a database, and the platform polls those same
tables as a data source. The add-on ships that database rather than asking an
operator to supply an address: locally it is the `baumkataster-db` container in
`docker-compose.yml`, in a cluster it is `demo-source-db` in `deploy/demo.yaml`.

The generator reads exactly one variable, `DEMO_DB_DSN`, and has no default —
a wrong-but-plausible address is the failure this path exists to avoid. Without
it, every SQL simulation is refused with a message saying so.

An operator with a database of their own deletes the shipped one and points
`DEMO_DB_DSN` somewhere else. Nothing else changes.

## Where the settings are kept

Each simulation's settings — what to generate, where to, how often, on or off —
are stored, and a restart resumes them. Live numbers (counters, the last
message) start fresh.

The service refuses to start until it is told where. `SIMULATOR_STATE_DSN` names
a Postgres database; the settings get a schema of their own (`simulator`), created
and migrated on start, so the compose database does locally (see `.env.example`).
`SIMULATOR_STATE_IN_MEMORY=1` keeps them in memory instead, and a restart forgets
every simulation — that has to be said out loud, like switching off authentication.

After a restart, a simulation that was on stays on even when its broker or
database cannot be reached yet: it shows the reason and is tried again after 5 s,
then twice as long each time, at most every 5 minutes, until it works or someone
switches it off.

No stored address may carry a username or password, since the settings are shown
to everyone signed in: a broker address with them is refused, and the platform's
read address is kept without them.

## The broker

This repo ships a stock Mosquitto (`broker/mosquitto.conf` — configuration only, no
code). It runs as its own container rather than inside the Node process, because NiFi
holds a long-lived subscription to it: sharing a process would drop that subscription
on every generator restart, and "is my data flowing?" would be ambiguous after every
code change.

It is a **simulation-only** broker. We are not offering municipalities messaging
infrastructure for real sensors — they have their own, and its security, retention
and availability are not ours to own. Going live means repointing the datasource at
their broker; because the payload shape is identical, nothing else changes.

The dev stack must be up first, since the broker joins its `civitas-network`.

`DEMO_BROKER_URL` is the broker a new MQTT simulation starts with, **as the
generator reaches it**: `mqtt://localhost:1884` on your machine (see
`.env.example`); in a cluster the chart sets it. Like `DEMO_DB_DSN` it has no
default, and unset, the form starts empty.

> Replaces `appstore-addon/demo-broker/docker-compose.yml`. Both use the container
> name `civitas-mosquitto`, so stop the old one before starting this:
> `docker compose -f ../appstore-addon/demo-broker/docker-compose.yml down`

## Deploying it

`deployment/` is the CIVITAS component: copy it into the deployment
repository's `components/` and add one line to the component list. It carries
its own chart, which deploys the control API, the web interface, and the broker
and database simulations write into. The last two are switchable for an
operator who already runs their own. See `deployment/README.md`.

## The UI

`ui/` is the add-on's own web interface: sign in with Keycloak, see every
simulation, switch them on and off, watch events arrive, and build or edit a
scenario field by field. It talks to the API below and to nothing else. See
`ui/README.md` to run it.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `PUT` | `/simulations/{id}` | Create or replace. Caller owns the id — the marketplace passes its dataset id |
| `GET` | `/simulations` | List, for reconciliation after a restart |
| `GET` | `/defaults` | `{ brokerUrl }` — what a new simulation is offered; `null` when unset |
| `GET` | `/simulations/{id}` | Status, including `publishedCount` and `lastPayload`, plus the `input` it was registered with — what the UI edits |
| `DELETE` | `/simulations/{id}` | Stop and forget |
| `POST` | `/simulations/{id}/switch_on` · `/switch_off` | Pause and resume without losing the scenario |
| `GET` | `/simulations/{id}/sample?count=5` | Render without publishing |
| Configured method | `/data/{id}` | REST data. Defaults to an open GET returning the complete array |
| `POST` | `/data/{id}/token` | Client credentials grant for OAuth2 REST simulations |
| `POST` | `/simulations/{id}/test` | Send a single real webhook batch even while paused. Returns the simulation status with the delivery result |
| `POST` | `/sample` | Render an unregistered scenario — powers a catalogue preview |
| `GET` | `/healthz` | Liveness: the process runs. Says whether it is ready and where settings are kept |
| `GET` | `/readyz` | Readiness: 200 once the stored simulations are loaded, 503 until then |

### Registering a simulation

```bash
curl -X PUT http://localhost:4300/simulations/my-dataset-id \
  -H 'Content-Type: application/json' \
  -d '{
    "transport": { "kind": "mqtt", "url": "mqtt://localhost:1884",
                   "topic": "civitas/musterhausen-trafficcounter" },
    "scenario": {
      "intervalSeconds": 10,
      "fields": {
        "counterId":    { "kind": "constant", "value": "counter-001" },
        "timestamp":    { "kind": "now" },
        "vehicleCount": { "kind": "dailyProfile", "min": 2, "max": 180,
                          "peakHours": [8, 17], "integer": true },
        "avgSpeedKmh":  { "kind": "randomWalk", "min": 5, "max": 60, "step": 3, "start": 30 },
        "direction":    { "kind": "enum", "values": ["inbound", "outbound"] },
        "location.lat": { "kind": "constant", "value": 49.79 },
        "location.lon": { "kind": "constant", "value": 9.93 }
      }
    }
  }'
```

Field keys are dotted paths, so nested payloads need no extra syntax.

### Name and origin

The id is a key, not a label: the marketplace builds it as
`<installationId>--<stream>` so an uninstall can sweep by prefix, and it never
changes. What a person reads is `name` and `description`. What ties a
simulation to the platform is `origin`, a structured snapshot of the portal
artifacts it feeds, each with the name the portal shows and the ids that find
it:

```json
"name": "Verkehrszählung Musterhausen · Zählstelle Promenade",
"origin": {
  "installationId": "8f3c…",
  "useCase": { "id": "urn:openurbanapps:usecase:…", "name": "Verkehrszählung", "version": "1.5.1" },
  "dataSet": { "name": "Verkehrszählung Musterhausen", "id": "c46fa1f9-…" },
  "dataSource": { "name": "Zählstellen-Feed", "urn": "urn:core:…:datasource:…", "id": "…" },
  "dataStructure": { "name": "Zählung", "urn": "urn:core:…:datastructure:…" },
  "stream": "zaehlstelle-promenade"
}
```

The UI matches a simulation to a portal data structure by `origin.dataStructure.urn`.
Every registration replaces the origin, so a renamed artifact is picked up the
next time the marketplace registers. A simulation made by hand carries one only
when it was built from a portal data structure, and then just that structure.
Editing a simulation in the UI keeps its origin.

### Generators

| Kind | Produces |
| --- | --- |
| `constant` | A fixed value |
| `now` | Current time, ISO-8601 |
| `enum` | One of `values`, at random |
| `randomWalk` | Drifts within `[min, max]`, at most `step` per tick. Stateful, so readings look related |
| `dailyProfile` | Follows the clock — low at night, peaking at `peakHours`. This is what makes data look real |
| `sequence` | `${prefix}${n}` — the only kind that can mint a unique key for a SQL table |
| `jitter` | Stateless scatter around `center`. The right kind for coordinates, which `randomWalk` would drag across the map |

### Cadence

`scenario.cadence` says how records arrive.

| Cadence | Behaviour |
| --- | --- |
| `interval` (default) | One record every `intervalSeconds`. SQL: tops the table up to `seedRows` at start, then `insertsPerTick` per tick, up to `maxRows`. See the write mode for `replace` |
| `fillToLimit` | SQL and REST. Tops the rows up to `maxRows` at start and writes nothing after |

`fillToLimit` is the shape of master data — a tree cadastre exists whole, it does
not grow by a row a minute. Both cadences count before they write, so a restart or
a second registration adds only what the table lacks.

```json
"scenario": { "cadence": "fillToLimit", "maxRows": 25, "table": { … }, "fields": { … } }
```

### Write mode

`scenario.writeMode` says what a tick does to the rows of a SQL or REST simulation.

| Write mode | Behaviour |
| --- | --- |
| `append` (default) | Adds rows, up to `maxRows`. The table grows into a history |
| `replace` | Swaps its rows for a fresh batch of `maxRows` rows on every tick, in one transaction. The key counts from its start again, so each batch carries the same keys; other running numbers keep counting |

`replace` keeps the same keys on purpose: the platform's PostGIS sink upserts and
never deletes, so new keys would pile up on the platform even though the source
table only ever holds one batch. With the same keys the platform overwrites its
rows and shows the current state, like a table of live readings. `seedRows` and
`insertsPerTick` do not apply; a SQL table's primary key must be a `sequence`,
and a REST list's key is its first `sequence` field. `replace` needs the
`interval` cadence.

A replace only ever deletes rows it wrote: rows marked `simuliert` whose key
starts with its own prefix. It never overwrites a row someone else wrote under
the same key, and it refuses a table without the `simuliert` column, which the
generator did not create and so cannot tell its own rows in. Because it
rewrites every row on every tick, it is held to 1,000 rows per second of
interval and 10,000 rows at most.

Rows a replace drops for good stay on the platform with their last values,
since it never deletes: switching an appending table to `replace`, or lowering
`maxRows`, leaves those rows there. The editor warns before such a save.

### REST

```json
{ "transport": { "kind": "rest" },
  "scenario": { "intervalSeconds": 60, "writeMode": "replace", "maxRows": 12,
                "fields": { "stadtteil": { "kind": "sequence", "prefix": "st-" },
                            "einwohner": { "kind": "randomWalk", "min": 5000, "max": 15000, "step": 50, "integer": true } } } }
```

A REST simulation keeps its rows in memory and serves them at `GET /data/{id}`:
a plain JSON array, the whole list on every call, the way most APIs of a
"Fachverfahren" answer. It takes `writeMode: "replace"` (the current state,
rewritten every tick) or `cadence: "fillToLimit"` (a fixed list, written once),
but no growing list: the rows live in memory, so after a restart its running
numbers would begin again and overwrite rows the platform already holds. A
growing history belongs to SQL or MQTT. There is no table description; field
keys may be dotted paths, as for MQTT. `maxRows` is required and at most
10,000 even when pagination is enabled. The response carries
`X-Simuliert: true` instead of a marker in the rows.

With the defaults, point an HTTP data source at the generator: `baseUrl` is the
generator's address as NiFi reaches it plus `/data`, the API call's `path` is
`/{id}`, no authentication, no `entriesPath`, no pagination, and the pipeline's
cron sets how often it fetches. `GET` and `HEAD` need no token.

The rows survive a pause and an edit. A restart of the service writes the list
again with the same keys, which the platform simply overwrites.

#### Simulating a platform HTTP connector

In the editor, select REST and choose the request method, authentication
and pagination. The detail page provides a copyable HTTP connector template.
Replace the example host with the generator address reachable from NiFi
and supply the credentials. Use HTTPS for authenticated sources. The optional HTTPS listener serves only data routes on port 4443 and
supports all authentication modes. Set REST_TLS_CERT and REST_TLS_KEY to
the server certificate and key in PEM format. An external ingress can
also terminate TLS for sources without client certificates.

An example transport for a paged endpoint is

```json
{
  "kind": "rest", "auth": "bearer", "secret": "demo-only",
  "pagination": "cursor", "pageSize": 25, "parameter": "after",
  "recordsPath": "$.items", "nextPath": "$.meta.next", "totalPath": "$.meta.total"
}
```

- `method` defaults to GET. POST, PUT, PATCH and DELETE also read simulated
  data. Optional `headers` and `query` maps require exact matches. POST, PUT
  and PATCH may require an exact UTF-8 `body`.
- `auth` defaults to `none`. Use `basic` with `username` and `secret`, or
  `bearer`, `header` or `query` with `secret`. The latter two use `header`
  for the parameter name (defaults `X-Api-Key` and `api_key`). Query values
  can appear in access logs.
- For `oauth2`, use `username` as client ID and `secret` as client secret.
  Request `grant_type=client_credentials` as form data with HTTP Basic
  authentication and the configured `scope`, if any. Access tokens expire
  after one hour or when the simulation is replaced or the service restarts.
- For `mtls`, set `fingerprint` to the client certificate SHA-256 digest
  (64 hex digits). Set `REST_TLS_CERT`, `REST_TLS_KEY` and `REST_TLS_CA`
  to the server certificate, private key and trusted client CA PEM files.
  Only mTLS sources require a trusted client certificate and matching
  fingerprint on `REST_TLS_PORT` (4443). Use TLS passthrough for mTLS.
  In Helm, set `generator.restTlsSecret` to a TLS Secret containing
  `tls.crt` and `tls.key`. For mTLS also set `generator.restClientCaSecret`
  to the Secret containing `ca.crt`. Both values may name the same Secret.
- `pagination` defaults to `none`. The default page size is 100. Override it
  with `pageSize` or the request size parameter (1–10,000). `parameter` and
  `sizeParameter` rename the position and size parameters.

| Mode | Defaults | How to continue |
| --- | --- | --- |
| `page` | `page=0&size=100` | Increment page, starting at `startPage` |
| `offset` | `offset=0&limit=100` | Advance by the returned count |
| `cursor` | `limit=100` | Send `$.next_cursor` as `cursor` in the query or a header with `cursorHeader: true` |
| `link` | `offset=0&limit=100` | Resolve `$.links.next` relative to the request URL |

Cursor and link return null at the end. `nextPath` changes the continuation
path. `countPath` and `totalPath` add the page count and total respectively.
With metadata, `recordsPath` defaults to `$.data`. Paths accept dotted and quoted members
and array indexes up to 9999, e.g. `$[0]['sensor data'].items`. Preview
shows at most 50 records with metadata for the full page. Each request
reads the current list. Use `fillToLimit` for a stable multi-page fixture.

### Webhook

Allow the exact target origin in `WEBHOOK_ALLOWED_ORIGINS` (comma-separated)
or the Helm list `generator.webhookAllowedOrigins`. The default list is
empty. HTTPS is required except for loopback development. Redirects are
never followed. For a private CA, set `NODE_EXTRA_CA_CERTS` to its PEM file
before starting Node or set `generator.webhookCaSecret` to a Secret with
`ca.crt`. This extends trust for all outgoing Node connections. Choose a Webhook source from the connected portal or enter
its URL manually. The portal token must be entered separately.

```json
{
  "transport": {
    "kind": "webhook", "url": "https://api.example.org/v1/webhooks/example",
    "auth": "bearer", "secret": "demo-only", "batchSize": 5,
    "recordsPath": "$.items", "timeoutMs": 10000, "retries": 0
  },
  "scenario": { "intervalSeconds": 10, "fields": { "id": { "kind": "sequence" } } },
  "enabled": false
}
```

Each interval sends one JSON POST. A single record is an object unless
`array: true`. A batch of 2–1,000 records is an array. Set `recordsPath`
to wrap either shape. Authentication defaults to `bearer`. Use `header`
with a custom header name or `none` for an open receiver. Additional
`headers` are plain text. A 2xx response counts as accepted. A 202 does
not confirm downstream processing. The detail page shows request counts,
latency, request ID, error details and the last batch. Scheduled sends skip
overlapping ticks. Up to five retries can resend the same body after
`retryDelayMs` (default 1,000 ms) on network failures, 408, 429 or 5xx.
Retries can create duplicates. The test button sends once without retries.

Use dedicated test credentials. REST and webhook `secret` values are stored
with the simulation in the configured state store. Reads return `********`.
An edit can keep that placeholder for an unchanged destination and auth
configuration. Never put secrets into ordinary headers, query maps or bodies.

## Design decisions

**Settings are stored, live state is not.** Simulations built in the UI exist
nowhere else, so their settings survive a restart. What the marketplace registers is
stored the same way, and a registration from the marketplace replaces the stored
version, edits made in the UI included. Counters, timers and connections start fresh.

**`PUT` with a caller-supplied id.** Uninstall can `DELETE /simulations/{datasetId}`
with no lookup table, and a retry converges instead of starting a second publisher.

**A replacement starts before the old version stops.** An edit that cannot start —
its broker is down, say — leaves the previous version running and answers with the
reason, instead of deleting the simulation. Changes to one simulation are applied one
after another, so two overlapping saves cannot leave a publisher running that nothing
tracks.

**A unique MQTT client id per simulation.** NiFi's own consumer uses a fixed client id
and its flows visibly kick each other off the broker with "session taken over". Two
publishers sharing an id would do the same, and the symptom — messages silently
stopping — is miserable to debug.

**Capped at 50 simulations.** A demo tool must not be able to flood a municipal broker.

## Not done yet

- An event channel (Server-Sent Events) so the UI can show a true live stream
  instead of polling `lastPayload`
- Deciding where "this is simulated" belongs. The current answer is a
  `simuliert` column the SQL writer adds to every row, which sits badly against
  this repo's one design rule: a real device is meant to be a drop-in
  replacement, and it would never send that column. The likelier right answer is
  the metadata layer — the dataset says it carries demo data, and neither the
  rows nor the messages are touched. That would also remove the column rather
  than add a matching flag to MQTT payloads.
- No role is demanded yet: any signed-in person may change simulations. The
  service supports `AUTH_REQUIRED_ROLE`, but no such role exists in the realm
- Verifying mapped mode live, which is what makes these payloads ingestible

## License

[EUPL-1.2](./LICENSE) - the licence CIVITAS/CORE uses upstream.

The funder logos in `logo/` are the trademarks of their owners. They are supplied
for the funding notice and are not licensed under the EUPL.

## Funding

This project is funded by the **Federal Ministry of Research, Technology and Space (BMFTR)** as part of the **[Prototype Fund](https://prototypefund.de/)**, an initiative by the Open Knowledge Foundation Germany. 

<div style="display: flex; gap: 20px; align-items: center; margin-top: 20px;">
  <a href="https://www.bmbf.de/" target="_blank"><img src="./logo/bmftr.svg" height="110" alt="BMFTR Logo" /></a>
  <a href="https://prototypefund.de/" target="_blank"><img src="./logo/ptf.svg" height="110" alt="Prototype Fund Logo" /></a>
</div>
