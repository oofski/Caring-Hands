# Caring Hands — Cloud Sync Contract (app v1.15.0, worker v1.14.0)

The Cloudflare Worker + D1 is a **shared queue brain**. Each clinic station runs the
Electron app and syncs the clinic's rows through the Worker so the queue moves through
live across devices. Offline-first: every install ships online, connected to the
clinic's built-in cloud; each laptop works alone when it cannot reach it and catches up
when it can (Admin → Cloud → "This clinic is online" switches one laptop to run offline).

## Identity & conflict model
- Every syncable row carries a stable **`uid`** (UUID v4) — the cloud identity. Local
  SQLite integer PKs stay for local foreign keys; the cloud keys everything by `uid`.
- Foreign keys travel as **parent uids**: `patient.event_uid`, and
  `triage/treatment/consent/xray.patient_uid`.
- **Stamps.** `updated_at` is `"<ISO-8601 UTC>@<device id>"`, unique and totally
  ordered by string comparison. Since v1.15.0 every change is stamped **past the
  version of the record it replaces** (`stampAfter`) — a deletion past the version it
  deletes, a "Set active" past every earlier choice — whatever the laptop's clock says.
  (Before, a laptop whose clock ran behind another's stamped its edit older than the
  version it edited; the Worker kept the old version and only that laptop showed the
  change — the Eugene clinic, Nov 2026.) Only that one record is moved past: a wrong
  clock does not spread to other records or laptops.
- **Records: newest wins, row by row, at the Worker.** The Worker overwrites a stored
  row only when the incoming `updated_at` is strictly newer (`>`), and a stored
  deletion only with a newer deletion or an explicit `undelete`.
- **Fields: newest wins, field by field, on the laptops (v1.15.0).** Every entity but
  `xray` carries `data._fs`: the stamp of each field's (or field group's) last change,
  listing only those stamped earlier than the row itself. A laptop receiving a record
  with `_fs` merges it into its own copy field by field, keeping the newer stamp of
  each; add-only lists (`triage.station_notes`, `treatment.addenda`) keep both sides'
  entries. When the merge differs from what it received, the laptop stamps the merged
  record anew and sends it back: the Worker gets both changes at once, and every other
  laptop on its next sync. A record without `_fs` (an older app; the online sign-up
  form) is applied whole, newer row wins, as before. Groups that change together:
  patient `status`+`dismissed_*`, `arrived_*`; triage signature+signer, `triaged_at`+
  name; treatment provider name+signature; user/staff `salt`+`hash`; consent signer,
  relationship, signature, time. A patient merged into "no-show" and "confirmed here"
  at once is here (`checked_in`). The Worker stores `_fs` inside `data` like any other
  field and needs no change.
- **What a laptop knows of each field** lives in `sync_fields` (per record: a short hash
  and a stamp per group, the version's stamp and content signature). It is filled for
  every record as it is sent or received, and — for records held from before v1.15.0 or
  changed by an older version of the app the laptop was put back on — the first time
  the record is seen settled. A record made here and never sent stamps its empty fields
  `"0"`, below any real value (two laptops can each start the same patient's vitals
  record; the empty one must not win). A record held from before, changed since, with
  no field state, is sent whole, as before.
- **Deletions.** The Worker never lets a deletion be undone except by an `undelete`
  (a restore). So a laptop receiving a deletion applies it even when its own copy is
  newer because of its own unsent change; it keeps its copy only when restoring the
  record itself, or when its newer copy came from another laptop through the Worker.
- Accountability names are **denormalized** into `data` (e.g. `vitals_by_name`) so other
  devices display "who did what" by name.

## Entities (sync `entity` values)
`event`, `staffdir`, `user`, `report`, `patient`, `triage`, `treatment`, `consent`,
`xray`. Staff accounts (`user`) and the standing staff list (`staffdir`) travel with
their salt and scrypt hash — never the password — so a login works on every laptop.

## Row envelope (used by both push and pull)
```json
{
  "entity": "patient",
  "uid": "8f...uuid",
  "event_uid": "1a...uuid",      // required for patient; null for event
  "patient_uid": "8f...uuid",    // required for triage/treatment/consent/xray
  "deleted": 0,                   // 1 = tombstone
  "updated_at": "2026-07-04T03:31:07.000Z",
  "data": { /* entity fields as JSON, incl. denormalized *_by_name */ }
}
```

## HTTP API (Worker)
Base URL = the deployed Worker, e.g. `https://caring-hands-sync.<subdomain>.workers.dev`.

- `GET /health` → `{ ok:true, service:"caring-hands-sync", version:"1.1.0", time:"<iso>" }`
  (no auth — used by the app's "Test connection").
- **Auth (all other routes):** header `Authorization: Bearer <CLINIC_KEY>`. The Worker
  compares against the `CLINIC_KEY` secret (constant-time). Mismatch → `401 {ok:false,error}`.
- `POST /v1/push` — body `{ device_id, rows: [<envelope>...] }`.
  Upserts each row into D1 with LWW. → `{ ok:true, applied:<n>, skipped:<n>, time:"<iso>" }`.
- `GET /v1/pull?since=<cursor>&event_uid=<uid>&limit=500` — returns rows with
  `seq > since` (optionally scoped to `event_uid`), ordered by `seq` asc.
  → `{ ok:true, rows:[<envelope>...], cursor:"<seq>", more:false, mode:"seq" }`.
  `cursor` = the last `seq` returned (or `since` when empty); the app stores it and
  passes it as the next `since`. `more:true` when the limit was hit (app pulls again).

  **Delivery order is the server's counter, never a clock (v1.5.0).** `seq` is assigned
  by the Worker on every write. Ordering by `updated_at` was unsafe: a row can reach the
  cloud with an *older* stamp than rows already delivered — a check-in made while a laptop
  was offline (its original edit time is deliberately preserved for fair LWW), or any write
  from a laptop whose clock is behind. A timestamp high-water cursor steps straight over
  those rows and never returns them, so a patient could be permanently visible on one
  laptop and missing on another. `seq` cannot be back-dated, so a late arrival is still
  delivered to every device that hasn't reached it.

  `updated_at` is unchanged and still decides last-write-wins — it answers "who edited
  last", which is a different question from "what has this device already been given".

  **Rolling updates:** a `since` that is a number (or empty) selects seq mode; a legacy
  `<iso>@<device>` cursor is served exactly as before (`mode:"time"`), so laptops can be
  updated one at a time. `GET /health` reports `seq:true` on a seq-capable server; the app
  uses that to switch its cursor over once, which also re-reads anything it had skipped.

## v1.14 — lanes, byte caps, atomic writes (sync_api 2)

A v1.14 Worker reports `sync_api: 2` and `caps` (including `atomic_seq`) on `/health`.
Everything above still works unchanged for older apps; v1.14 apps add the following,
and fall back to the protocol above, in the same sync cycle, whenever a server does not
answer in it.

**Writes are atomic.** Each write takes its `seq` and stores its row in ONE D1 batch, so
no row is ever visible while a lower `seq` it reserved is still unwritten. (Before v1.14
the two were separate calls, and a pull landing between them could step a laptop past a
row for good.) Last-write-wins and sticky deletions are decided inside the same SQL
statement: a stored row changes only if the incoming `updated_at` is newer AND (the stored
row is live, OR the incoming row is a deletion, OR it carries `undelete`).

**Push, v2.** Body `{ device_id, proto: 2, origin: "<per-run token>", rows }`. Answer:
```json
{ "ok": true, "proto": 2, "applied": 3, "skipped": 1, "complete": false, "max_rows": 40,
  "results": ["applied", "skipped", "applied", "applied", "retry", "..."], "time": "<iso>" }
```
`results` is index-aligned with `rows`: `applied` / `skipped` / `invalid` are final (the app
marks them sent), `too_big` can never be stored as it is (the app sets it aside until it is
edited), `retry` was not stored this time (the request ran out of D1 statements — the
Workers free plan allows 50 — and the app re-sends it at once, at most `max_rows` per
request). Rows are written in request order, and nothing after the first `retry` is stored.
An older app (no `proto`) gets `ok:true` only when every row is final, and
`{ ok:false, partial:true }` with HTTP 503 when only some were stored — an HTTP error, as
the old worker's 500 was, because v1.12/v1.13 treat any 2xx as a good cycle and would show
"Cloud · synced". The stored rows are skipped cheaply when the app sends the batch again.

**Pull, v2.**
```
GET /v1/pull?proto=2&since=9007199254740991&limit=1
            &since_e=&since_p=&since_k=&since_x=     lane cursors
            &rows=1000&max_bytes=<bytes>&origin=<token>&echo_min=<seq>
            &device=<device id>&backlog=<json>
```
`since=9007199254740991&limit=1` is the probe: an older Worker ignores the rest and answers
an empty legacy page, which the app takes as "use the old protocol" (and asks again in ten
minutes). The four lanes partition every row:

| lane | holds |
|---|---|
| `e` | every deletion (x-ray tombstones included), clinics, the volunteer list |
| `p` | staff accounts, kept reports, patients |
| `k` | everything else clinical: vitals and routing, treatment, consents |
| `x` | x-ray images |

A lane is served only if every earlier lane drained in the same response, so parents
always arrive before their children, and a laptop that has fallen behind gets every
check-out before the image backlog. Pages are capped at `max_bytes` (64 KiB–8 MiB; the
first row of a response always goes, so one row bigger than the cap still moves — alone). The answer:
```json
{ "ok": true, "proto": 2, "mode": "seq", "head": "5120", "instance": "<db id>", "more": true,
  "lanes": { "e": { "cursor": "5120", "more": false, "left": 0, "left_exact": true },
             "x": { "cursor": "3301", "more": true, "left": 140, "left_exact": true }, "...": {} },
  "peers": [{ "device": "...", "who": "FRONT-DESK", "clinical": 0, "xrays": 3, "bytes": 912000, "at": "<iso>" }],
  "rows": [{ "lane": "p", "seq": 5101, "entity": "patient", "...": "..." }] }
```
- A row this app run pushed itself (`origin` = its token, `seq > echo_min`) comes back as
  a **stub** — `own: 1`, no `data`. The app accepts a page of stubs only if applying the
  full rows would change nothing locally; otherwise it discards the whole page and asks
  again with `echo_min` raised past it, which brings the full rows.
- A lane cursor never moves backwards and never past `head`; an app that sees otherwise
  applies nothing from that page. A lane that drained advances to the highest `seq` in
  the response, keeping every lane close to the frontier.
- `reset: "cursor_ahead"` (a cursor past `head`) or a changed `instance` means a different
  database behind the same address: the app starts from nothing and re-sends everything.
- `backlog` (`{c, x, b, t, w, e}`: unsent clinical rows, x-rays, bytes, records this laptop
  can never send — too big for the cloud, or refused — the station name, and the clinic
  (event uid) it is on) is stored when it changes and otherwise about every 5 minutes,
  all-clears included, so the server knows when each laptop was last heard from. It is
  written outside the read batch, so a refused write never fails the pull.
- `peers=0|1`: the other stations' reports are returned (`peers`, each with `age`, measured on
  the server's clock, `ev`, and `off`/`older` where set) only when asked — an app asks about
  once a minute and always on the sync just before Finish / Delete — so an idle pull reads
  only its own report. Stations holding something come first.
- `POST /v1/signoff {device_id, reason: 'closed'|'offline', backlog}`: a laptop closing, or
  switched to run offline, says so. A sign-off explains why a station went quiet; it never
  excuses it (a laptop closed with everything sent can be reopened without wifi, and one
  switched to offline goes on working). Once it has signed off, the app sends no further
  page (each carries its report, which would overwrite the sign-off) until it is online again.
- An older app is recorded from its uploads (it cannot say what it holds); a report it left
  from v1.14 is read before the upload is written and counted down by the x-rays the upload
  newly stores.
- Kept: 60 days with something outstanding (an older app's included), 30 days otherwise.
- Finish clinic names: a station with something outstanding; one holding records the cloud
  can never take; a station of this clinic that signed off (closed, or switched to run
  offline — at once, worded accordingly) or has simply not been heard from for 15 minutes;
  one on an older version; and, when the cloud gives no
  reports at all, that it cannot see the other stations. Each is confirmed by the person; the
  go-ahead names what was shown, judged as of the screen they confirmed on.

**App side (v1.14).** Settings: `cloud_lanes` (`{v:1, e, p, k, x, base}`), `cloud_cursor` =
the lowest lane (so an older version, if a laptop is downgraded, re-reads rather than
skips), `cloud_server_instance`, `cloud_sync_gen` (bumped by every reset; a cycle that
started before a reset saves nothing), `cloud_refused`, `cloud_sync_state` (what the last
good pull said about completeness, for the Finish guard). Lanes, waiting rows and the
instance are saved in ONE SQLite transaction after each page is applied. The rows waiting
for a parent are never truncated.

**Worker settings (optional, Settings → Variables):**
- `SYNC_V2 = off` — the kill switch: the Worker answers every app in the old protocol (its
  errors included), and every v1.14 app falls back to it within one sync.
- `SYNC_STATEMENT_BUDGET` — D1 statements one request may use (10–950, default 950). The
  Worker also learns a lower figure on its own when a request is refused for using too many.

## D1 schema
One table `sync_rows` (generic, so new fields never need a migration):
```sql
CREATE TABLE IF NOT EXISTS sync_rows (
  uid         TEXT PRIMARY KEY,
  entity      TEXT NOT NULL,
  event_uid   TEXT,
  patient_uid TEXT,
  deleted     INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,         -- device stamp; decides last-write-wins
  data        TEXT NOT NULL,         -- JSON string of the envelope.data
  seq         INTEGER                -- server delivery counter; decides pull order
);
CREATE INDEX IF NOT EXISTS idx_sync_updated ON sync_rows(updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_event   ON sync_rows(event_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_entity  ON sync_rows(entity);
CREATE INDEX IF NOT EXISTS idx_sync_seq     ON sync_rows(seq);
-- The counter itself. Every write takes the next value atomically.
CREATE TABLE IF NOT EXISTS sync_seq (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);
-- v1.14: origin (which app run wrote the row) and nbytes (stored size, read
-- without touching the data); sync_meta (schema marker, instance id, backlogs);
-- one partial covering index per lane.
CREATE TABLE IF NOT EXISTS sync_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
```
The Worker migrates an existing database on its own (adds `seq`, backfills it from each
row's insertion order, seeds the counter), so a redeploy needs no CLI step.

## App side (already implemented in src/main/cloud.js + db.js)
- Settings (in local `settings` table): `cloud_url`, `cloud_key`, `cloud_enabled` ('1'/'0'),
  `cloud_device_id` (uuid), `cloud_cursor` (iso), `cloud_last_push` (iso), `cloud_last_ok` (iso).
- `db.collectSyncRows(sinceIso)` → envelopes for locally-changed rows.
- `db.applyRemoteRows(rows)` → upserts remote envelopes into local SQLite (remapping parent
  uids → local ids, preferring denormalized names), never echoing them back as dirty.
- Engine loop (main process): push dirty → pull deltas → apply, every ~4s when enabled.
