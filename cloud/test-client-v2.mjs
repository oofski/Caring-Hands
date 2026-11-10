#!/usr/bin/env node
// The v1.14 sync CLIENT (src/main/db.js + cloud.js), tested against the REAL
// worker over HTTP on real SQLite — the sync rig's server (scripts/syncrig) —
// with a stand-in "peer" laptop that pushes rows straight to the server.
//
//   node cloud/test-client-v2.mjs
//   CLIENT_SRC=scripts/syncrig/.versions/1f8c3c2 node cloud/test-client-v2.mjs
//
// The second form runs the same checks against v1.13's client, which must FAIL
// the ones this release fixes: that is how each check is known to test
// something. (Checks that need a v1.14 function report it missing.)
//
// Every laptop here talks only to 127.0.0.1. The app's built-in default cloud
// is the clinic's real server; the URL is set before the sync engine loads.

import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { startServer, KEY } from '../scripts/syncrig/server.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SRC = process.env.CLIENT_SRC ? path.resolve(process.env.CLIENT_SRC) : path.join(REPO, 'src/main');
const CUR_WORKER = path.join(HERE, 'worker.js');
// The worker clinics run today (unchanged since v1.11.0).
const OLD_WORKER = (() => {
  const dir = path.join(REPO, 'scripts/syncrig/.versions/1f8c3c2');
  const f = path.join(dir, 'worker.js');
  if (!fs.existsSync(f)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, execFileSync('git', ['show', '1f8c3c2:cloud/worker.js'], { cwd: REPO })); }
  return f;
})();

const db = require(path.join(SRC, 'db.js'));
let cloud = null;
let admin = null;
let dataDir = null;
let raw = null; // a second connection to the laptop's database, for counting and for simulating damage

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
let passed = 0, failed = 0;
function check(ok, name, detail = '') {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}
const has = (fn) => typeof db[fn] === 'function';

// What this laptop downloads and uploads, measured on the wire.
const realFetch = globalThis.fetch;
const meter = { down: 0, up: 0 };
globalThis.fetch = async (input, init = {}) => {
  if (init.body) meter.up += Buffer.byteLength(String(init.body));
  const res = await realFetch(input, init);
  meter.down += Number(res.headers.get('content-length') || 0);
  return res;
};

// A cycle may still be running from a timer (applyConfig starts one). Wait for
// it: syncOnce answers {busy:true} straight away while one is in flight.
async function idle() { while (cloud && cloud.status().running) await sleep(25); }
async function freshLaptop(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local URL: ' + url);
  if (cloud) { cloud.stop(); await idle(); }
  try { if (raw) raw.close(); } catch (_e) { /* closed */ }
  try { db.close(); } catch (_e) { /* first */ }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chv2-'));
  db.init(dataDir);
  db.setSyncMeta({ url, key: KEY, mode: 'online', cursor: '' });
  if (!cloud) cloud = require(path.join(SRC, 'cloud.js'));
  cloud._resetTuning();
  if (cloud.rotateEchoToken) cloud.rotateEchoToken();
  admin = db.login('admin', 'admin');
  raw = new Database(path.join(dataDir, 'caring-hands.db'));
  return dataDir;
}
const n = (sql, ...a) => raw.prepare(sql).get(...a).n;
const statusOf = (first) => { const r = raw.prepare('SELECT status FROM patients WHERE first_name = ? ORDER BY id DESC').get(first); return r ? r.status : null; };

// ---- a stand-in peer laptop, pushing rows straight to the server ----------
let tick = 0;
const stamp = (who = 'peer') => new Date(Date.UTC(2026, 9, 1, 8, 0, 0) + (tick++) * 1000).toISOString() + '@' + who;
async function peer(server, rows, device = 'peer-laptop') {
  for (let i = 0; i < rows.length; i += 200) {
    const res = await realFetch(server.url + '/v1/push', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
      body: JSON.stringify({ device_id: device, rows: rows.slice(i, i + 200) }),
    });
    const j = await res.json();
    if (!j.ok) throw new Error('peer push failed: ' + JSON.stringify(j).slice(0, 200));
  }
}
const eventRow = (uid, name = 'Peer Clinic') => ({ entity: 'event', uid, event_uid: null, patient_uid: null, deleted: 0, updated_at: stamp(),
  data: { name, location: 'Sandy', start_date: '2026-10-01', end_date: null, languages: '["en"]', active: 1, created_at: '2026-10-01T08:00:00.000Z', selected_at: stamp(), prereg_open: 1 } });
const patientRow = (ev, uid, first, status = 'waiting', at = stamp()) => ({ entity: 'patient', uid, event_uid: ev, patient_uid: null, deleted: 0, updated_at: at,
  data: { language: 'en', first_name: first, last_name: 'Peer', dob: '1980-01-01', gender: null, phone: null, email: null, demographics: '{}', medical_history: '{}', dental_history: '{}', status, created_at: '2026-10-01T08:00:00.000Z', dismissed_at: null, dismissed_by_name: null, arrived_at: null, arrived_by_name: null } });
const triageRow = (pu, bp = 120) => ({ entity: 'triage', uid: uuid(), event_uid: null, patient_uid: pu, deleted: 0, updated_at: stamp(),
  data: { complaint: 'Pain', status: 'waiting', bp_systolic: bp, bp_diastolic: 80, heart_rate: 70, flags: '{}', checklist: '{}', teeth: '[]', teeth_notes: '{}', emt_review: '{}', bp_rechecks: '[]', emt_signed_off: 0 } });
const xrayRow = (pu, bytes) => ({ entity: 'xray', uid: uuid(), event_uid: null, patient_uid: pu, deleted: 0, updated_at: stamp(),
  data: { station: null, image_png: 'data:image/jpeg;base64,' + crypto.randomBytes(bytes).toString('base64'), note: 'peer', created_at: '2026-10-01T09:00:00.000Z', tooth: '3' } });
function clinic(nPatients) {
  const ev = uuid();
  const pts = Array.from({ length: nPatients }, (_, i) => ({ uid: uuid(), first: 'Peer' + String(i).padStart(2, '0') }));
  const rows = [eventRow(ev)];
  for (const p of pts) rows.push(patientRow(ev, p.uid, p.first));
  for (const p of pts) rows.push(triageRow(p.uid));
  return { ev, pts, rows };
}
// One sync cycle of this test's own, never a {busy:true} no-op.
async function sync() { await idle(); return cloud.syncOnce(); }
async function syncUntil(pred, max = 30) {
  for (let i = 0; i < max; i++) { if (pred()) return i; await sync(); }
  return pred() ? max : -1;
}
const SIGNED = [{ type: 'general', signer_name: 'Test Patient', signature_png: 'data:image/png;base64,' + Buffer.alloc(300, 9).toString('base64') }];
function localPatient(first, extra = {}) {
  return db.createPatient(admin, { first_name: first, last_name: 'Local', demographics: {}, medical_history: {},
    dental_history: { reason: 'Pain', visit_type: 'filling' }, route: 'dentist', consents: SIGNED, ...extra });
}
function localClinic(name = 'Local Clinic') { const ev = db.createEvent(admin, { name }); db.setActiveEvent(admin, ev.id); return ev; }

// A forwarding proxy, so one address can be pointed at a different server —
// what a clinic sees when the database behind its address is replaced.
async function proxy(target) {
  const p = { target, failPush: false };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, p.target);
    if (p.failPush && u.pathname === '/v1/push') { req.resume(); res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"bad gateway"}'); return; }
    const up = http.request(u, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { try { res.writeHead(502); res.end(); } catch (_e) { /* gone */ } });
    req.pipe(up);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${srv.address().port}`;
  p.close = () => new Promise((r) => srv.close(r));
  return p;
}

console.log(`client under test: ${path.relative(REPO, SRC) || SRC}`);

// ===========================================================================
// 1. Lanes: a laptop far behind gets the check-out before the image backlog.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const c = clinic(40);
  await peer(server, c.rows);
  for (let i = 0; i < 120; i += 10) await peer(server, Array.from({ length: 10 }, (_, j) => xrayRow(c.pts[(i + j) % 5].uid, 150 * 1024)));
  // The check-out is the LAST thing the server received: behind all 120 images.
  await peer(server, [patientRow(c.ev, c.pts[39].uid, 'Peer39', 'dismissed')]);
  await freshLaptop(server.url);
  server.setOpts({ downBps: 10 * 125000, upBps: 5 * 125000 }); // 10 / 5 Mbit
  const t0 = Date.now();
  await sync();
  const ms = Date.now() - t0;
  const xr = n('SELECT COUNT(*) AS n FROM xrays');
  check(statusOf('Peer39') === 'dismissed', 'lanes: a laptop far behind sees the check-out in its first cycle, ahead of 120 x-rays', `${ms}ms, ${xr}/120 images here`);
  check(xr < 120, '...while the images are still on their way (they no longer hold it up)', `${xr}/120`);
  check(n("SELECT COUNT(*) AS n FROM triage WHERE bp_systolic IS NOT NULL") === 40, '...and every patient’s vitals came with it');
  server.clearLinks();
  await syncUntil(() => n('SELECT COUNT(*) AS n FROM xrays') === 120, 40);
  check(n('SELECT COUNT(*) AS n FROM xrays') === 120, '...then every image arrives', `${n('SELECT COUNT(*) AS n FROM xrays')}/120`);
  check((db.getSyncPending() || []).length === 0, '...and nothing is left waiting for a parent');
  await server.close();
}

// ===========================================================================
// 2. Rows waiting for their parent are never dropped, however many.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const ev = uuid();
  await peer(server, [eventRow(ev)]);
  // 5200 sets of vitals whose patients reach the server only later.
  const pts = Array.from({ length: 5200 }, (_, i) => ({ uid: uuid(), first: 'Late' + i }));
  await peer(server, pts.map((p) => triageRow(p.uid)));
  await freshLaptop(server.url);
  server.failNextPulls(1, null, 1); // the SECOND page fails, with the first page's rows already waiting
  await syncUntil(() => false, 4);
  const parked = (db.getSyncPending() || []).length;
  check(parked === 5200, 'orphans: 5200 rows waiting for their patient are all kept (v1.13 kept 5000 and dropped the rest)', `${parked} kept`);
  await peer(server, pts.map((p) => patientRow(ev, p.uid, p.first)));
  await syncUntil(() => n('SELECT COUNT(*) AS n FROM triage') === 5200, 10);
  check(n('SELECT COUNT(*) AS n FROM triage') === 5200, '...and when the patients arrive, every one of them gets their vitals', `${n('SELECT COUNT(*) AS n FROM triage')}/5200`);
  await server.close();
}

// ===========================================================================
// 2b. The same against the worker clinics run today (the old protocol).
// ===========================================================================
{
  const server = await startServer({ workerPath: OLD_WORKER });
  const ev = uuid();
  await peer(server, [eventRow(ev)]);
  const pts = Array.from({ length: 1500 }, (_, i) => ({ uid: uuid(), first: 'Old' + i }));
  await peer(server, pts.map((p) => triageRow(p.uid)));
  await freshLaptop(server.url);
  server.failNextPulls(1, null, 2); // the third request (probe, page, then this) fails
  await syncUntil(() => false, 6);
  check((db.getSyncPending() || []).length === 1500, 'orphans (old protocol): a failed page does not lose the rows already waiting', `${(db.getSyncPending() || []).length} kept`);
  await peer(server, pts.map((p) => patientRow(ev, p.uid, p.first)));
  await syncUntil(() => n('SELECT COUNT(*) AS n FROM triage') === 1500, 10);
  check(n('SELECT COUNT(*) AS n FROM triage') === 1500, '...and every one of them is applied when its patient arrives', `${n('SELECT COUNT(*) AS n FROM triage')}/1500`);
  await server.close();
}

// ===========================================================================
// 3. A reset during a sync wins over the sync.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const c = clinic(30);
  await peer(server, c.rows);
  await freshLaptop(server.url);
  server.DB.setLimits({ latencyMs: 150 });
  await idle();
  const running = cloud.syncOnce();
  await sleep(60);
  db.resetSyncCursor(); // what "Re-sync everything" does, while the cycle is mid-flight
  await running;
  server.DB.setLimits({ latencyMs: 0 });
  const cur = db.getSyncMeta().cursor;
  check(cur === '' && !db.getSetting('cloud_lanes'), 'reset: a sync already in flight cannot save its place back over "Re-sync everything"', `cursor after: ${JSON.stringify(cur)}`);
  await syncUntil(() => n('SELECT COUNT(*) AS n FROM patients WHERE last_name = ?', 'Peer') === 30, 6);
  check(n('SELECT COUNT(*) AS n FROM patients WHERE last_name = ?', 'Peer') === 30, '...and the next sync reads the whole clinic again');
  await server.close();
}

// ===========================================================================
// 4. Echo: a laptop does not download its own uploads back.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic();
  const p = localPatient('Echo');
  await sync();
  const before = { ...meter };
  for (let i = 0; i < 12; i++) db.addXray(admin, p.id, { image_png: 'data:image/jpeg;base64,' + crypto.randomBytes(300 * 1024).toString('base64'), tooth: String(i + 1) });
  for (let i = 0; i < 5; i++) await sync();
  const up = meter.up - before.up, down = meter.down - before.down;
  check(up > 3e6 && down < up * 0.05, 'echo: the x-ray laptop does not download the images it just uploaded', `up ${(up / 1e6).toFixed(1)}MB, down ${(down / 1e6).toFixed(2)}MB`);
  // Another laptop (no origin of its own) gets the full images.
  const lanes = 'since_e=0&since_p=0&since_k=0&since_x=0';
  const other = await (await realFetch(`${server.url}/v1/pull?proto=2&since=9007199254740991&limit=1&${lanes}&rows=1000&max_bytes=8388608`, { headers: { authorization: 'Bearer ' + KEY } })).json();
  const imgs = (other.rows || []).filter((r) => r.entity === 'xray');
  check(imgs.length === 12 && imgs.every((r) => r.data && String(r.data.image_png || '').length > 300000), '...while any other laptop still gets every image in full', `${imgs.length} full`);

  // A stub is believed only if this laptop really has the row. Lose one image
  // locally (as a restore of an older file would), then re-read: it comes back.
  raw.prepare('DELETE FROM xrays WHERE id = (SELECT MAX(id) FROM xrays)').run();
  db.resetSyncCursor(); // NOT a token rotation: the server still sends stubs
  await syncUntil(() => n('SELECT COUNT(*) AS n FROM xrays') === 12, 6);
  check(n('SELECT COUNT(*) AS n FROM xrays') === 12, '...and a stub for an image this laptop no longer holds is refused and fetched in full', `${n('SELECT COUNT(*) AS n FROM xrays')}/12`);
  await server.close();
}

// ===========================================================================
// 5. Against the worker clinics run today: v1.13 behaviour, one probe.
// ===========================================================================
{
  const server = await startServer({ workerPath: OLD_WORKER });
  const c = clinic(20);
  await peer(server, c.rows);
  await peer(server, Array.from({ length: 15 }, (_, j) => xrayRow(c.pts[j % 3].uid, 100 * 1024)));
  await freshLaptop(server.url);
  localClinic('Mine');
  localPatient('OldWorker');
  for (let i = 0; i < 8; i++) await sync();
  const probes = server.log.filter((e) => e.path === '/v1/pull' && /(^|&)proto=2/.test(e.qs)).length;
  check(probes <= 1, 'old server: the new protocol is asked for at most once (then every ten minutes)', `${probes} probe(s) in 8 cycles`);
  check(n('SELECT COUNT(*) AS n FROM patients WHERE last_name = ?', 'Peer') === 20 && n('SELECT COUNT(*) AS n FROM xrays') === 15, '...and the whole clinic arrives the old way');
  check(!!server.serverPatient('OldWorker'), '...and this laptop’s patients reach it');
  check(!db.getSyncMeta().lastError, '...with no error showing', db.getSyncMeta().lastError);
  await server.close();
}

// ===========================================================================
// 6. A different database behind the same address.
// ===========================================================================
{
  const A = await startServer({ workerPath: CUR_WORKER });
  const B = await startServer({ workerPath: CUR_WORKER });
  const E = await startServer({ workerPath: CUR_WORKER });
  const px = await proxy(A.url);
  const a = clinic(5);
  await peer(A, a.rows);
  await freshLaptop(px.url);
  localClinic('Moving Clinic');
  for (let i = 0; i < 4; i++) localPatient('Mover' + i);
  for (let i = 0; i < 3; i++) await sync();
  check(!!A.serverPatient('Mover3'), '(setup) the laptop’s patients are on the first database');
  // B already holds more rows than this laptop has read from A, so only the
  // database's identity tells them apart.
  const b = clinic(150);
  await peer(B, b.rows);
  px.target = B.url;
  await syncUntil(() => !!B.serverPatient('Mover3') && n('SELECT COUNT(*) AS n FROM patients WHERE first_name = ?', 'Peer149') > 0, 10);
  check(!!B.serverPatient('Mover3'), 'new database: this laptop sends everything it holds to a database it has never synced with');
  check(n('SELECT COUNT(*) AS n FROM patients WHERE first_name = ?', 'Peer149') > 0, '...and reads that database from the start');
  // An empty database: this laptop's place is ahead of everything it holds.
  px.target = E.url;
  await syncUntil(() => !!E.serverPatient('Mover3'), 10);
  check(!!E.serverPatient('Mover3'), '...and the same for an empty one (this laptop’s place is past its end)');
  await px.close(); await A.close(); await B.close(); await E.close();
}

// ===========================================================================
// 6b. "Re-sync everything", and THEN the database behind the address is replaced.
// ===========================================================================
{
  const A = await startServer({ workerPath: CUR_WORKER });
  const B = await startServer({ workerPath: CUR_WORKER });
  const px = await proxy(A.url);
  await freshLaptop(px.url);
  localClinic('Resync Then Swap');
  for (let i = 0; i < 5; i++) localPatient('Solo' + i);
  await syncUntil(() => db.collectSyncRows(100000).rows.length === 0, 6);
  check(!!A.serverPatient('Solo4'), '(setup) on the first database');
  px.target = 'http://127.0.0.1:9'; // the laptop is offline...
  await cloud.resyncAll(); // ...when someone presses Re-sync everything
  px.target = B.url; // and the database behind the address is a new one
  await syncUntil(() => !!B.serverPatient('Solo4'), 8);
  check(!!B.serverPatient('Solo4'), 'Re-sync then a new database: this laptop\'s records still reach it (Re-sync used to forget which database they had been sent to)');
  await px.close(); await A.close(); await B.close();
}

// ===========================================================================
// 7. Changing the server address in settings.
// ===========================================================================
{
  const A = await startServer({ workerPath: CUR_WORKER });
  const B = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(A.url);
  localClinic('Switching');
  localPatient('Switcher');
  await sync(); await sync();
  check(!!A.serverPatient('Switcher'), '(setup) on the old server');
  cloud.applyConfig({ url: B.url });
  cloud.stop();
  await idle();
  await syncUntil(() => !!B.serverPatient('Switcher'), 8);
  check(!!B.serverPatient('Switcher'), 'new address: what this laptop already sent to the old server is sent to the new one');
  await A.close(); await B.close();
}

// ===========================================================================
// 8. A row the cloud can never store is set aside, not re-sent for ever.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic('Big Signature');
  const big = [{ type: 'general', signer_name: 'Huge', signature_png: 'data:image/png;base64,' + 'A'.repeat(2050000) }];
  localPatient('HugeSig', { consents: big });
  await sync();
  // Uploads carrying the 2MB signature (every other row here is tiny).
  const sends = () => server.log.filter((e) => e.path === '/v1/push' && e.reqBytes > 2e6).length;
  const after1 = sends();
  await sync(); await sync(); await sync();
  check(after1 >= 1 && sends() === after1, 'refused: a consent too big for the cloud is not sent again unchanged every cycle', `${after1} then ${sends()}`);
  check(!!server.serverPatient('HugeSig'), '...while the patient it belongs to does reach the cloud');
  localPatient('After');
  await sync();
  check(!!server.serverPatient('After'), '...and so does everything after it');
  raw.prepare("UPDATE consents SET signer_name = 'Huge Edited' WHERE signer_name = 'Huge'").run();
  await sync();
  check(sends() === after1 + 1, '...and it is tried again once it is edited', `${after1} then ${sends()}`);
  await server.close();
}

// ===========================================================================
// 9. Rows the server could not store this time stay waiting (free plan).
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic('Free Plan');
  await sync(); await sync(); // the server sets itself up on the first requests
  for (let i = 0; i < 60; i++) localPatient('Free' + i);
  server.DB.setLimits({ maxQueries: 40 });
  await sync();
  // Every row this laptop now counts as sent must really be on the server.
  const stored = new Set(server.DB._store.keys());
  const tables = ['patients', 'triage', 'consents'];
  const sentUids = [];
  const stillDirty = new Set(db.collectSyncRows(100000, { skip: ['xray'] }).rows.map((r) => r.uid));
  for (const t of tables) for (const r of raw.prepare(`SELECT uid FROM ${t} WHERE uid IS NOT NULL`).all()) if (!stillDirty.has(r.uid)) sentUids.push(r.uid);
  const lost = sentUids.filter((u) => !stored.has(u));
  check(sentUids.length > 0 && stillDirty.size > 0, '(setup) the first cycle stores some rows and not others', `${sentUids.length} sent, ${stillDirty.size} still to send`);
  check(lost.length === 0, 'free plan: nothing is marked sent that the server did not store', `${lost.length} marked sent but missing, of ${sentUids.length}`);
  await syncUntil(() => !!server.serverPatient('Free59') && db.collectSyncRows(100000).rows.length === 0, 30);
  check(db.collectSyncRows(100000).rows.length === 0 && !!server.serverPatient('Free59'), '...and the rest all get through on the following cycles');
  await server.close();
}

// ===========================================================================
// 10. A broken answer in the new protocol is not believed.
// ===========================================================================
{
  const asked = [];
  const bogus = uuid();
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/v1/push') return send({ ok: true });
    if (u.pathname === '/v1/pull') {
      asked.push(u.searchParams.get('proto') === '2' ? 'v2' : 'legacy');
      if (u.searchParams.get('proto') === '2') {
        // A lane cursor past the server's own counter: impossible, so wrong.
        const lane = { cursor: '99', more: false, left: 0, left_exact: true };
        return send({ ok: true, proto: 2, mode: 'seq', head: '5', instance: 'bogus-db-0001', more: false, lanes: { e: lane, p: lane, k: lane, x: lane }, peers: [],
          rows: [{ lane: 'e', seq: 99, ...eventRow(bogus, 'Bogus Clinic') }] });
      }
      return send({ ok: true, rows: [], cursor: u.searchParams.get('since') || '0', more: false });
    }
    return send({ ok: true, seq: true });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await freshLaptop(`http://127.0.0.1:${srv.address().port}`);
  const r = await sync();
  check(n('SELECT COUNT(*) AS n FROM events WHERE uid = ?', bogus) === 0, 'sanity: rows from a page whose cursors make no sense are not applied');
  check(asked.join(',') === 'v2,legacy' && r.ok, '...and the laptop pulls the old way in the same cycle', asked.join(','));
  check(db.getSyncMeta().cursor === '0' || db.getSyncMeta().cursor === '', '...without saving the bad cursor', db.getSyncMeta().cursor);
  await sync(); await sync();
  check(asked.join(',') === 'v2,legacy,v2,legacy,v2,legacy', '...a bad answer or two is not enough to give up on the new protocol', asked.join(','));
  await sync(); await sync();
  check(asked.slice(6).join(',') === 'legacy,legacy', '...but after three in a row it stops asking for a while', asked.join(','));
  await new Promise((r2) => srv.close(r2));
}

// ===========================================================================
// 11. The one-time heal: rows an older server let a laptop step past.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const c = clinic(10);
  await peer(server, c.rows);
  await peer(server, Array.from({ length: 6 }, (_, j) => xrayRow(c.pts[j % 3].uid, 60 * 1024)));
  await freshLaptop(server.url);
  await syncUntil(() => false, 3);
  // The state of a laptop that synced the old way, upgraded, and had once been
  // stepped past one patient's vitals by the old server's race.
  const head = Number(db.getSyncMeta().cursor || 0) || 50;
  raw.prepare('DELETE FROM triage WHERE patient_id = (SELECT id FROM patients WHERE first_name = ?)').run('Peer07');
  db.setSetting('cloud_lanes', ''); db.setSetting('cloud_lanes_heal', '');
  db.setSyncMeta({ cursor: String(head) });
  const healFrom = server.log.length;
  await sync();
  const imagesAgain = server.log.slice(healFrom).filter((e) => e.path === '/v1/pull' && /xray/.test(e.entities || '')).length;
  check(n('SELECT COUNT(*) AS n FROM triage t JOIN patients p ON p.id = t.patient_id WHERE p.first_name = ?', 'Peer07') === 1,
    'heal: on the first sync in lanes, clinical rows a laptop had been stepped past are read again', JSON.stringify({ head, lanes: db.getSetting('cloud_lanes'), err: db.getSyncMeta().lastError }));
  check(imagesAgain === 0, '...without re-downloading the images', `${imagesAgain} page(s) carried x-rays again`);
  await server.close();
}

// ===========================================================================
// 12. The lane cursors' bookkeeping (db.js only).
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  if (!has('getSyncLanes') || !has('commitPull')) {
    check(false, 'lanes bookkeeping: getSyncLanes / commitPull exist');
  } else {
    db.setSetting('cloud_lanes_heal', 'v1');
    db.setSyncMeta({ cursor: '50' });
    check(JSON.stringify(db.getSyncLanes()) === '{"e":50,"p":50,"k":50,"x":50}', 'lanes: an upgraded laptop starts every lane at its old cursor');
    const gen = db.syncGen();
    check(db.commitPull({ gen, lanes: { e: 60, p: 70, k: 80, x: 40 }, pending: [] }) === true, '(commit)');
    check(db.getSyncMeta().cursor === '40', 'lanes: the old single cursor is kept at the lowest lane, so a downgrade re-reads rather than skips');
    check(JSON.stringify(db.getSyncLanes()) === '{"e":60,"p":70,"k":80,"x":40}', 'lanes: ...and the lanes are read back as saved');
    db.setSyncMeta({ cursor: '75' }); // an older version pulled the old way, up to 75
    check(JSON.stringify(db.getSyncLanes()) === '{"e":75,"p":75,"k":80,"x":75}', 'lanes: an old-style pull past them lifts every lane to it');
    db.setSyncMeta({ cursor: '10' }); // an older version reset
    check(JSON.stringify(db.getSyncLanes()) === '{"e":10,"p":10,"k":10,"x":10}', 'lanes: an old-style reset below them brings every lane back');
    db.setSyncMeta({ cursor: '2026-01-01T00:00:00.000Z@x' });
    check(db.getSyncLanes() === null, 'lanes: a timestamp cursor never seeds lanes');
    db.setSyncMeta({ cursor: '10' });
    check(db.commitPull({ gen: gen - 1, lanes: { e: 99, p: 99, k: 99, x: 99 }, pending: [{ x: 1 }] }) === false
      && db.getSyncMeta().cursor === '10' && (db.getSyncPending() || []).length === 0, 'lanes: a commit from before a reset saves nothing');
  }
  await server.close();
}

// ===========================================================================
// 13. The x-ray signature cache changes nothing but the time.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic('Cache');
  const p = localPatient('Cached');
  for (let i = 0; i < 6; i++) db.addXray(admin, p.id, { image_png: 'data:image/jpeg;base64,' + crypto.randomBytes(40 * 1024).toString('base64'), tooth: String(i + 1) });
  db.markSynced(db.collectSyncRows(3, { only: ['xray'], tombstones: false }).mark); // half sent
  const shape = (r) => JSON.stringify({ rows: r.rows.map((x) => [x.uid, x.updated_at, x.data.tooth]), mark: r.mark.map((m) => [m.id, m.sig]) });
  const on1 = shape(db.collectSyncRows(400, { only: ['xray'], tombstones: false }));
  db.setSetting('cloud_xray_sigcache', 'off');
  const off = shape(db.collectSyncRows(400, { only: ['xray'], tombstones: false }));
  db.setSetting('cloud_xray_sigcache', '');
  const on2 = shape(db.collectSyncRows(400, { only: ['xray'], tombstones: false }));
  check(on1 === off && off === on2, 'x-ray cache: what is sent is identical with the cache on and off');
  const clean = db.listXrays(p.id)[0];
  db.markSynced(db.collectSyncRows(400, { only: ['xray'], tombstones: false }).mark);
  check(db.collectSyncRows(400, { only: ['xray'], tombstones: false }).rows.length === 0, '(all sent)');
  db.updateXrayTooth(admin, clean.id, '30');
  const again = db.collectSyncRows(400, { only: ['xray'], tombstones: false });
  check(again.rows.length === 1 && again.rows[0].data.tooth === '30', 'x-ray cache: an edit to an image already sent is noticed and sent');
  raw.prepare("UPDATE xrays SET note = 'raw edit' WHERE id = ?").run(clean.id); // any writer, not just the app's functions
  const again2 = db.collectSyncRows(400, { only: ['xray'], tombstones: false });
  check(again2.rows.length === 1 && again2.rows[0].data.note === 'raw edit', 'x-ray cache: ...whoever makes it');
  // Something rebuilt the table and dropped the triggers: every kept hash goes.
  if (n("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'xray_sig'")) {
    db.markSynced(again2.mark);
    check(db.collectSyncRows(400, { only: ['xray'], tombstones: false }).rows.length === 0, '(clean again)');
    for (const t of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_xray_sig%'").all()) raw.exec(`DROP TRIGGER "${t.name}"`);
    raw.prepare("UPDATE xrays SET note = 'unseen edit' WHERE id = ?").run(clean.id);
    db.close(); db.init(dataDir);
    const healed = db.collectSyncRows(400, { only: ['xray'], tombstones: false });
    check(healed.rows.some((r) => r.data.note === 'unseen edit'), 'x-ray cache: an edit made while its triggers were missing is still noticed after restart');
  } else check(false, 'x-ray cache: the cache table exists');
  await server.close();
}

// ===========================================================================
// 14. An export taken before other stations' rows arrived is not enough.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  const ev = localClinic('Export Watermark');
  const p = localPatient('Exported');
  await sync();
  db.recordClinicExport(ev.id, { patients: 1, xlsxPath: '/tmp/x.xlsx', backupPath: '/tmp/x.chbak.json' });
  check(db.finishPreflight(ev.id).needs_export === false, '(an export clears the way)');
  // Another station x-rays this patient after the export was taken.
  const pu = raw.prepare('SELECT uid FROM patients WHERE id = ?').get(p.id).uid;
  await peer(server, [xrayRow(pu, 20 * 1024)]);
  await sync();
  const pre = db.finishPreflight(ev.id);
  check(pre.needs_export === true && pre.arrivals_since_export === 1, 'export: an x-ray that arrived from another station after the export means exporting again', JSON.stringify({ needs: pre.needs_export, since: pre.arrivals_since_export }));
  let msg = '';
  try { db.finishEvent(admin, ev.id); } catch (e) { msg = e.message; }
  check(/again/.test(msg), '...and finishing is refused until then', msg.slice(0, 80));
  db.recordClinicExport(ev.id, { patients: 1, xlsxPath: '/tmp/y.xlsx', backupPath: '/tmp/y.chbak.json' });
  check(db.finishPreflight(ev.id).needs_export === false, '...which a fresh export clears');
  // A check-out made on another laptop re-sends only the patient row.
  const evUid = raw.prepare('SELECT uid FROM events WHERE id = ?').get(ev.id).uid;
  await peer(server, [patientRow(evUid, pu, 'Exported', 'dismissed', '2099-01-01T00:00:00.000Z@desk')]);
  await sync();
  const pre2 = db.finishPreflight(ev.id);
  check(pre2.needs_export === true && pre2.arrivals_since_export === 1, 'export: so does a check-out made on another laptop (the patient row alone)', JSON.stringify({ needs: pre2.needs_export, since: pre2.arrivals_since_export }));
  await server.close();
}

// ===========================================================================
// 16. A new server address saved while a sync is in flight.
// ===========================================================================
{
  const A = await startServer({ workerPath: CUR_WORKER });
  const B = await startServer({ workerPath: CUR_WORKER });
  const c = clinic(300);
  await peer(A, c.rows);
  await freshLaptop(A.url);
  localClinic('Own Records');
  for (let i = 0; i < 20; i++) localPatient('Own' + i); // this laptop's own, still to send
  A.DB.setLimits({ latencyMs: 120 });
  const flying = cloud.syncOnce();
  await sleep(40);
  cloud.applyConfig({ url: B.url });
  cloud.stop();
  await flying; await idle();
  A.DB.setLimits({ latencyMs: 0 });
  await syncUntil(() => false, 4);
  await syncUntil(() => db.collectSyncRows(100000).rows.length === 0, 6);
  const here = raw.prepare("SELECT uid FROM patients WHERE last_name = 'Peer'").all().map((r) => r.uid);
  const onB = new Set(B.DB._store.keys());
  const stranded = here.filter((u) => !onB.has(u));
  check(stranded.length === 0, 'address change mid-sync: every patient this laptop holds reaches the new server (none marked sent from the old one)', `${here.length} here, ${stranded.length} not on the new server`);
  const own = raw.prepare("SELECT uid FROM patients WHERE last_name = 'Local'").all().map((r) => r.uid);
  const ownMissing = own.filter((u) => !onB.has(u));
  check(own.length === 20 && ownMissing.length === 0, '...including this laptop\'s own records, whose upload to the old server was in flight', `${own.length - ownMissing.length}/${own.length} on the new server`);
  await A.close(); await B.close();
}

// ===========================================================================
// 17. Rows waiting for a parent are saved row by row, not rewritten whole.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  const hasTable = n("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'sync_pending'") === 1;
  if (!hasTable) check(false, 'waiting rows: kept in a table of their own');
  else {
    raw.exec('CREATE TABLE IF NOT EXISTS pend_writes (n INTEGER); INSERT INTO pend_writes VALUES (0);');
    raw.exec("CREATE TRIGGER IF NOT EXISTS pend_w_i AFTER INSERT ON sync_pending BEGIN UPDATE pend_writes SET n = n + 1; END;");
    raw.exec("CREATE TRIGGER IF NOT EXISTS pend_w_u AFTER UPDATE ON sync_pending BEGIN UPDATE pend_writes SET n = n + 1; END;");
    const writes = () => raw.prepare('SELECT n FROM pend_writes').get().n;
    const big = () => ({ ...xrayRow(uuid(), 200 * 1024) });
    const list = Array.from({ length: 60 }, big);
    db.commitPull({ gen: db.syncGen(), cursor: '10', pending: list });
    const w1 = writes();
    list.push(big());
    db.commitPull({ gen: db.syncGen(), cursor: '11', pending: list });
    check(w1 === 60 && writes() === 61, 'waiting rows: a page that adds one waiting x-ray writes one row, not all 61 images again', `${w1} then ${writes()}`);
    db.commitPull({ gen: db.syncGen(), cursor: '12', pending: list.slice(30) });
    check(db.pendingCounts().rows === 31 && writes() === 61, '...and rows that stop waiting are simply removed');

    raw.exec('DROP TRIGGER pend_w_i; DROP TRIGGER pend_w_u; DROP TABLE pend_writes;');
    // An upgrade from v1.13, which kept them in one settings value.
    db.setSyncPending([]);
    db.setSetting('cloud_pending', JSON.stringify([triageRow(uuid()), triageRow(uuid())]));
    db.close(); db.init(dataDir);
    check(db.getSyncPending().length === 2, 'waiting rows: an upgrade from v1.13 carries over what was waiting');
    // A laptop put back on v1.13 and then upgraded again loses nothing.
    const OLD_DB = path.join(REPO, 'scripts/syncrig/.versions/1f8c3c2/db.js');
    if (fs.existsSync(OLD_DB) && SRC === path.join(REPO, 'src/main')) {
      const vitals = triageRow(uuid(), 180), film = xrayRow(uuid(), 300 * 1024);
      db.setSyncPending([vitals, film]);
      db.close();
      const old = require(OLD_DB);
      old.init(dataDir);
      const seen = old.getSyncPending().map((r) => r.uid);
      check(seen.includes(vitals.uid), 'downgrade: v1.13 still sees the vitals that were waiting for their patient', JSON.stringify(seen));
      const later = triageRow(uuid(), 150);
      old.setSyncPending(old.getSyncPending().concat([later])); // v1.13 parks a row of its own
      old.close();
      db.init(dataDir);
      const back = new Set(db.getSyncPending().map((r) => r.uid));
      check(back.has(vitals.uid) && back.has(film.uid) && back.has(later.uid), 'downgrade: ...and upgraded again, nothing that was waiting is lost (the image v1.13 could not see included)', JSON.stringify([...back].length));
    }
  }
  await server.close();
}

// ===========================================================================
// 18. A laptop whose uploads fail still tells the others it has unsent rows.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const px = await proxy(server.url);
  await freshLaptop(px.url);
  localClinic('Failing Uplink');
  await sync(); await sync();
  for (let i = 0; i < 5; i++) localPatient('Unsent' + i);
  px.failPush = true;
  await sync(); await sync();
  const row = server.DB._sqlite.prepare("SELECT v FROM sync_meta WHERE k = ?").get('backlog:' + db.getSyncMeta().deviceId);
  const b = row ? JSON.parse(row.v) : null;
  check(!!b && b.clinical > 0, 'backlog: a laptop whose uploads keep failing still reports that it has unsent records', JSON.stringify(b));
  // An image too big for the cloud (an older version's, or a USB import) is reported as held here only.
  px.failPush = false;
  const pBig = raw.prepare('SELECT id FROM patients ORDER BY id DESC').get().id;
  raw.prepare("INSERT INTO xrays (patient_id, station, image_png, note, created_at, updated_at) VALUES (?, 's', ?, 'big', datetime('now'), datetime('now'))").run(pBig, 'data:image/jpeg;base64,' + 'A'.repeat(2000000));
  await sync(); await sync();
  const row2 = server.DB._sqlite.prepare("SELECT v FROM sync_meta WHERE k = ?").get('backlog:' + db.getSyncMeta().deviceId);
  const b2 = row2 ? JSON.parse(row2.v) : null;
  check(!!b2 && b2.stuck === 1, 'backlog: an image too big for the cloud is reported as held on this laptop only', JSON.stringify(b2));
  await px.close(); await server.close();
}

// ===========================================================================
// 19. After "Re-sync everything" the guard does not answer from before it.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  await sync(); await sync();
  const before = cloud.syncCompleteness();
  await server.close();
  await cloud.resyncAll();
  const after = cloud.syncCompleteness();
  check(before.reachable && !before.behind && (!after.reachable || after.behind), 'reset: after Re-sync everything (cloud now out of reach) the laptop no longer counts as caught up', JSON.stringify({ before: [before.reachable, before.behind], after: [after.reachable, after.behind] }));
}

// ===========================================================================
// 20. A v2 answer whose results do not line up marks nothing sent.
// ===========================================================================
{
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c2) => { body += c2; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/v1/push') return send({ ok: true, proto: 2, applied: 0, skipped: 0, complete: false, max_rows: 400, results: ['applied'] });
      if (u.pathname === '/v1/pull') return send({ ok: true, rows: [], cursor: u.searchParams.get('since') || '0', more: false });
      return send({ ok: true, seq: true });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await freshLaptop(`http://127.0.0.1:${srv.address().port}`);
  localClinic('Misaligned');
  localPatient('Misaligned1');
  const dirtyBefore = db.collectSyncRows(100000).rows.length;
  await sync();
  check(dirtyBefore > 1 && db.collectSyncRows(100000).rows.length === dirtyBefore, 'push: an answer whose per-row results do not match the upload marks nothing as sent', `${dirtyBefore} before, ${db.collectSyncRows(100000).rows.length} after`);
  await new Promise((r) => srv.close(r));
}

// ===========================================================================
// 21. A row that can never be applied does not hold this laptop's uploads
//     behind an image download.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const c = clinic(4);
  await peer(server, c.rows);
  await freshLaptop(server.url);
  await sync(); await sync();
  db.setSyncPending([triageRow(uuid())]); // its patient will never come
  await peer(server, Array.from({ length: 40 }, (_, j) => xrayRow(c.pts[j % 4].uid, 150 * 1024)));
  server.setOpts({ downBps: 250000 }); // 2 Mbit: about 24 s of images
  const t0 = Date.now();
  const r = await sync();
  const ms = Date.now() - t0;
  server.clearLinks();
  check(r.again === true && ms < 15000 && n('SELECT COUNT(*) AS n FROM xrays') < 40, 'images: one row that can never be applied does not stop the laptop from giving its own uploads a turn', `${ms}ms, again ${r.again}`);
  await server.close();
}

// ===========================================================================
// 22. An idle cycle hashes the chart rows once, not twice.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic('Idle');
  for (let i = 0; i < 5; i++) localPatient('Idle' + i);
  await sync(); await sync();
  const real = db.collectSyncRows;
  let chartCollects = 0;
  db.collectSyncRows = (max, opts = {}) => { if (!(opts.only && opts.only.includes('xray'))) chartCollects++; return real(max, opts); };
  try { await sync(); } finally { db.collectSyncRows = real; }
  check(chartCollects === 1, 'idle: a cycle with nothing to send reads the chart rows once', `${chartCollects} chart collects`);
  await server.close();
}

// ===========================================================================
// 23. On the free plan, uploads stay at the size the server can store.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic('Free Sizes');
  await sync(); await sync();
  for (let i = 0; i < 100; i++) localPatient('Size' + i);
  server.DB.setLimits({ maxQueries: 50 });
  const before = server.log.length;
  await syncUntil(() => db.collectSyncRows(100000).rows.length === 0, 40);
  const pushes = server.log.slice(before).filter((e) => e.path === '/v1/push');
  const sent = pushes.reduce((a, e) => a + (e.rows || 0), 0);
  const distinct = 100 * 3; // patient, triage, consent each
  check(db.collectSyncRows(100000).rows.length === 0 && sent <= distinct * 2, 'free plan: uploads stay near what the server can store (not 8x it on every other request)', `sent ${sent} rows to store ${distinct}`);
  await server.close();
}

// ===========================================================================
// 24. Starting over against a new database does not rewrite the images, and
//     still sends them.
// ===========================================================================
{
  const A = await startServer({ workerPath: CUR_WORKER });
  const B = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(A.url);
  localClinic('Images Move');
  const p = localPatient('Imaged');
  for (let i = 0; i < 120; i++) db.addXray(admin, p.id, { image_png: 'data:image/jpeg;base64,' + crypto.randomBytes(30 * 1024).toString('base64'), tooth: String((i % 32) + 1) });
  await syncUntil(() => db.collectSyncRows(100000).rows.length === 0, 16);
  raw.exec('CREATE TABLE IF NOT EXISTS xw (n INTEGER); DELETE FROM xw; INSERT INTO xw VALUES (0);');
  raw.exec('CREATE TRIGGER IF NOT EXISTS xw_u AFTER UPDATE ON xrays BEGIN UPDATE xw SET n = n + 1; END;');
  const pxB = await proxy(B.url);
  pxB.failPush = true; // hold the uploads, to count what the move itself rewrites
  cloud.applyConfig({ url: pxB.url });
  cloud.stop(); await idle();
  const atMove = raw.prepare('SELECT n FROM xw').get().n;
  pxB.failPush = false;
  await syncUntil(() => [...B.DB._store.values()].filter((r) => r.entity === 'xray').length === 120, 30);
  raw.exec('DROP TRIGGER xw_u; DROP TABLE xw;');
  check([...B.DB._store.values()].filter((r) => r.entity === 'xray').length === 120, 'new database: the images are sent to it too');
  // The move plus the first cycle it starts: two batches of 40, not all 120.
  check(atMove <= 80, '...and the move does not rewrite every image row at once to mark them (a few dozen a cycle at most)', `${atMove} of 120 rewritten by the move`);
  await pxB.close();
  await A.close(); await B.close();
}

// ===========================================================================
// 25. A slow link: an image that takes longer than 20 s still arrives.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  const c = clinic(1);
  await peer(server, c.rows);
  await freshLaptop(server.url);
  await sync();
  await peer(server, [xrayRow(c.pts[0].uid, 1400 * 1024)]); // ~1.9 MB as sent
  server.setOpts({ downBps: 80000 }); // ~0.6 Mbit: about 24 s for that one image
  await sync();
  server.clearLinks();
  check(n('SELECT COUNT(*) AS n FROM xrays') === 1, 'slow link: an image that takes longer than 20 s to arrive is not given up on while it is still arriving', db.getSyncMeta().lastError || '');
  await server.close();
}

// ===========================================================================
// 26. On the worker clinics run today, a slow catch-up still lets this laptop's
//     own check-outs out (its pages are not capped in bytes).
// ===========================================================================
{
  const server = await startServer({ workerPath: OLD_WORKER });
  const c = clinic(4);
  await peer(server, c.rows);
  await freshLaptop(server.url);
  localClinic('Old Slow');
  await sync(); await sync();
  await peer(server, Array.from({ length: 60 }, (_, j) => xrayRow(c.pts[j % 4].uid, 300 * 1024)));
  server.setOpts({ downBps: 125000 }); // 1 Mbit: ~24 MB of images, minutes of downloading
  const flying = cloud.syncOnce();
  await sleep(2000);
  localPatient('MadeDuringCatchup');
  const t0 = Date.now();
  let reached = null;
  for (let i = 0; i < 240 && reached == null; i++) {
    if (server.serverPatient('MadeDuringCatchup')) { reached = Date.now() - t0; break; }
    await sleep(250);
    if (!cloud.status().running) cloud.syncOnce();
  }
  await flying.catch(() => {});
  server.clearLinks();
  await idle();
  check(reached != null && reached < 45000, 'old server, slow link: a check-out made during a long image catch-up goes out within the 20 s page deadline (not after a five-minute page)', reached == null ? 'not within 60 s' : `${reached} ms`);
  await server.close();
}

// ===========================================================================
// 27. A few passing errors do not pin uploads at one row a request.
// ===========================================================================
{
  const server = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(server.url);
  localClinic('Hiccups');
  await sync(); await sync();
  for (let i = 0; i < 100; i++) localPatient('Hic' + i);
  server.DB.setFaults({ failBatches: 6, failBatchMessage: 'D1_ERROR: D1 DB is overloaded. Too many requests queued.' });
  const cycles = await syncUntil(() => db.collectSyncRows(100000).rows.length === 0, 12);
  check(cycles >= 0 && cycles <= 6, 'push: after a few passing D1 errors, a 300-row backlog drains in a few cycles (not one row a request for ten minutes)', `${cycles < 0 ? 'not in 12' : cycles} cycle(s)`);
  await server.close();
}

// ===========================================================================
// 28. Put back on v1.13 straight after a start-over, a laptop still sends its x-rays.
// ===========================================================================
if (SRC === path.join(REPO, 'src/main') && fs.existsSync(path.join(REPO, 'scripts/syncrig/.versions/1f8c3c2/db.js'))) {
  const A = await startServer({ workerPath: CUR_WORKER });
  const B = await startServer({ workerPath: CUR_WORKER });
  const pxB = await proxy(B.url);
  pxB.failPush = true; // the move has started, but nothing has gone up to the new database yet
  await freshLaptop(A.url);
  localClinic('Downgrade Move');
  const p = localPatient('Filmed');
  for (let i = 0; i < 3; i++) db.addXray(admin, p.id, { image_png: 'data:image/jpeg;base64,' + crypto.randomBytes(100 * 1024).toString('base64'), tooth: String(i + 1) });
  await syncUntil(() => db.collectSyncRows(100000).rows.length === 0, 8);
  cloud.applyConfig({ url: pxB.url });
  cloud.stop(); await idle();
  db.close();
  const old = require(path.join(REPO, 'scripts/syncrig/.versions/1f8c3c2/db.js'));
  old.init(dataDir);
  const films = old.collectSyncRows(100000, { only: ['xray'], tombstones: false }).rows.length;
  old.close();
  db.init(dataDir);
  check(films === 3, 'downgrade: put back on v1.13 right after moving to a new database, the laptop still sees its x-rays as unsent', `${films}/3`);
  await pxB.close(); await A.close(); await B.close();
}

// ===========================================================================
// 29. Signing off (closing, or switched to run offline): said once, and no
//     page of a sync still in flight lands after it to overwrite it. The
//     other stations' reports are asked for about once a minute, not on
//     every page.
// ===========================================================================
if (typeof require(path.join(SRC, 'cloud.js')).signOff !== 'function') check(false, 'sign-off: the client signs off when closing (v1.14)');
else {
  const so = { signoffs: [], pulls: [], more: false, delayMs: 0, x: 0 };
  const wall = Date.now; // the server's clock, which the test's fast-forward below does not move
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/v1/signoff') { so.signoffs.push({ at: wall(), ...JSON.parse(body || '{}') }); return send({ ok: true }); }
      if (u.pathname === '/v1/push') {
        const rows = (JSON.parse(body || '{}').rows || []);
        return send({ ok: true, proto: 2, applied: rows.length, skipped: 0, complete: true, max_rows: 400, results: rows.map(() => 'applied') });
      }
      if (u.pathname === '/v1/pull') {
        so.pulls.push({ at: wall(), peers: u.searchParams.get('peers') });
        // An image download that goes on for a while: every page moves on.
        if (so.more) so.x++;
        const lane = (more, cursor = '0') => ({ cursor, more, left: more ? 50 : 0, left_exact: true });
        const out = { ok: true, proto: 2, mode: 'seq', head: '100000', instance: 'signoff-db-0001', more: so.more,
          lanes: { e: lane(false), p: lane(false), k: lane(false), x: lane(so.more, String(so.x)) },
          ...(u.searchParams.get('peers') !== '0' ? { peers: [] } : {}), rows: [] };
        setTimeout(() => send(out), so.delayMs);
        return undefined;
      }
      return send({ ok: true, seq: true });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await freshLaptop(`http://127.0.0.1:${srv.address().port}`);
  localClinic('Signing Off');
  await sync();
  // Reports: about once a minute, and always before a removal is checked.
  let k = so.pulls.length;
  await sync(); await sync();
  const quick = so.pulls.slice(k).map((p) => p.peers);
  k = so.pulls.length;
  await idle(); await cloud.syncOnce({ reports: true });
  const asked = so.pulls.slice(k).map((p) => p.peers);
  const realNow = Date.now;
  Date.now = () => realNow() + 61000;
  let later;
  try { k = so.pulls.length; await sync(); later = so.pulls.slice(k).map((p) => p.peers); } finally { Date.now = realNow; }
  check(quick.length > 0 && quick.every((p) => p === '0') && asked.includes('1') && later.includes('1'),
    'reports: the other stations\' reports are asked for about once a minute, and before a removal — not on every pull', JSON.stringify({ quick, asked, later }));
  // Switched to run offline while an image download is in flight.
  so.more = true; so.delayMs = 120;
  cloud.applyConfig({ mode: 'online' }); // the four-second timer running, as in the app
  await sleep(400);
  cloud.applyConfig({ mode: 'offline' });
  for (let i = 0; i < 80 && so.signoffs.length < 1; i++) await sleep(25);
  await idle(); await sleep(300);
  const off = so.signoffs[0];
  const afterOff = off ? so.pulls.filter((p) => p.at > off.at).length : -1;
  check(!!off && off.reason === 'offline' && off.backlog && typeof off.backlog.x === 'number' && afterOff === 0,
    'sign-off: switched to run offline mid-download, the laptop says so, and no page of the download lands after it', JSON.stringify({ reason: off && off.reason, pagesAfter: afterOff }));
  // Closing while an image download is in flight, the timer running.
  cloud.applyConfig({ mode: 'online' });
  await sleep(400);
  const closing = await cloud.signOff({ reason: 'closed' });
  const closed = so.signoffs[1];
  await sleep(4500); // a four-second timer, had it been left running, would have synced again
  const afterClose = closed ? so.pulls.filter((p) => p.at > closed.at).length : -1;
  check(closing.ok === true && !!closed && closed.reason === 'closed' && afterClose === 0,
    'sign-off: closing mid-download, nothing is sent after the sign-off — neither the rest of the download nor the next timed sync', JSON.stringify({ ok: closing.ok, reason: closed && closed.reason, pagesAfter: afterClose }));
  so.more = false; so.delayMs = 0;
  cloud.applyConfig({ mode: 'online' }); // back online: reporting again
  await idle(); k = so.pulls.length; await sync();
  check(so.pulls.length > k, 'sign-off: ...and switched back online, it syncs (and reports) again', `${so.pulls.length - k} pull(s)`);
  cloud.stop(); await idle();
  await new Promise((r) => srv.close(r));
}

// ===========================================================================
// 30. The Eugene clinic (Nov 2026): an edit is never stamped older than the
//     version it edits, whatever another laptop's clock says, and a record is
//     merged field by field, so a lagging laptop's stale copy of one field
//     cannot undo another laptop's change to it.
// ===========================================================================
{
  const S = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(S.url);
  const stored = (uid) => { const r = S.DB._sqlite.prepare('SELECT updated_at, data FROM sync_rows WHERE uid = ?').get(uid); return r ? { at: r.updated_at, data: JSON.parse(r.data) } : null; };
  const ahead = (min) => new Date(Date.now() + min * 60000).toISOString();
  const ev = uuid(), pu = uuid();
  // The front desk's laptop runs an hour fast: it checked this patient in.
  const deskAt = ahead(60) + '@fastdesk';
  await peer(S, [{ ...eventRow(ev, 'Eugene Fairgrounds'), updated_at: deskAt }, patientRow(ev, pu, 'Fast1', 'checked_in', deskAt)], 'fastdesk');
  await sync(); await sync();
  // Vitals, here, a few minutes later by the real clock, sends them on.
  raw.prepare("UPDATE patients SET status = 'triaged', updated_at = ? WHERE uid = ?").run(new Date().toISOString(), pu);
  await sync(); await sync();
  const s1 = stored(pu);
  check(s1 && s1.data.status === 'triaged' && s1.at > deskAt,
    'clock: a change made after seeing a record stamped by a laptop whose clock runs an hour fast still reaches the cloud (it used to be stamped older and dropped)', s1 ? `${s1.data.status} ${s1.at}` : 'no row');
  // A front desk that is behind (it never received the change) confirms the
  // patient's arrival. Its record carries its stale "checked in", stamped as
  // when it last changed; only the arrival is new.
  const lagAt = ahead(120) + '@lagdesk';
  const oldFs = {};
  for (const k of ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'demographics', 'medical_history', 'dental_history', 'status', 'created_at']) oldFs[k] = deskAt;
  const stale = patientRow(ev, pu, 'Fast1', 'checked_in', lagAt);
  stale.data = { ...stale.data, arrived_at: ahead(119), arrived_by_name: 'Desk', _fs: oldFs };
  await peer(S, [stale], 'lagdesk');
  await sync(); await sync(); await sync();
  const here = raw.prepare('SELECT status, arrived_at FROM patients WHERE uid = ?').get(pu);
  const s2 = stored(pu);
  check(here.status === 'triaged' && !!here.arrived_at, 'merge: a lagging laptop\'s stale "checked in" does not undo "sent on" here, and its arrival is kept', JSON.stringify(here));
  check(s2 && s2.data.status === 'triaged' && !!s2.data.arrived_at, 'merge: ...and the merged record goes back to the cloud, so every laptop gets both changes', s2 ? JSON.stringify({ status: s2.data.status, arrived: s2.data.arrived_at }) : 'no row');
  const quiet = db.collectSyncRows(1000).rows.length;
  check(quiet === 0, 'merge: ...and then nothing more is sent (no back-and-forth)', `${quiet} row(s) still to send`);
  // A record from a laptop still on an older version (no field stamps) is
  // applied whole when it is newer, exactly as before.
  const oldApp = patientRow(ev, pu, 'Fast1', 'dismissed', ahead(180) + '@oldapp');
  await peer(S, [oldApp], 'oldapp');
  await sync(); await sync();
  check(raw.prepare('SELECT status FROM patients WHERE uid = ?').get(pu).status === 'dismissed', 'merge: a newer record from a laptop on an older version is applied whole, as before');
  await S.close();
}

// ===========================================================================
// 31. v1.15.0, after review: field merges and stamps that must not go wrong.
// ===========================================================================
if (typeof db.applyRemoteRows === 'function') {
  const S = await startServer({ workerPath: CUR_WORKER });
  await freshLaptop(S.url);
  const stored = (uid) => { const r = S.DB._sqlite.prepare('SELECT updated_at, deleted, data FROM sync_rows WHERE uid = ?').get(uid); return r ? { at: r.updated_at, deleted: r.deleted, data: JSON.parse(r.data || '{}') } : null; };
  const at = (min) => new Date(Date.now() + min * 60000).toISOString();
  const idOf = (uid) => raw.prepare('SELECT id FROM patients WHERE uid = ?').get(uid).id;
  const hasFieldState = () => !!raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_fields'").get();
  const ev = uuid();
  await peer(S, [eventRow(ev, 'Review Clinic')], 'peerA');
  await sync(); await sync();
  db.setActiveEvent(admin, raw.prepare('SELECT id FROM events WHERE uid = ?').get(ev).id);
  const TRIAGE0 = { complaint: null, flags: '[]', checklist: '{}', teeth: '[]', teeth_notes: '{}', notes: null, xray_count: 0, xray_station: null, assigned_to: null, status: 'waiting', triage_signature: null, triage_signer_name: null, triaged_at: null, bp_systolic: null, bp_diastolic: null, heart_rate: null, vitals_at: null, blood_thinner: 0, blood_thinner_detail: null, route: null, routed_at: null, emt_review: '{}', emt_signed_off: 0, bp_rechecks: '[]', triaged_by_name: null, vitals_by_name: null, routed_by_name: null, station_notes: '[]' };
  const zeroFs = (data) => Object.fromEntries(Object.entries(data).filter(([, v]) => v == null || v === '' || v === 0 || v === '[]' || v === '{}').map(([k]) => [k, '0']));

  // a. An online sign-up has no vitals record. Vitals starts one with the blood
  //    pressure; the desk, mid-sync, starts its own (a note). The desk's empty
  //    fields must not beat the blood pressure.
  const pa = uuid();
  await peer(S, [patientRow(ev, pa, 'DupeVitals', 'checked_in')], 'peerA');
  await sync(); await sync();
  db.addStationNote(admin, idOf(pa), 'From the desk');
  const vit = { ...TRIAGE0, status: 'ready', bp_systolic: 182, bp_diastolic: 104, heart_rate: 88, vitals_at: at(-1), route: 'dentist', routed_at: at(-1), emt_signed_off: 1, vitals_by_name: 'EMT', routed_by_name: 'EMT' };
  const tvUid = uuid();
  db.applyRemoteRows([{ entity: 'triage', uid: tvUid, event_uid: null, patient_uid: pa, deleted: 0, updated_at: at(-1) + '@vitalsA', data: { ...vit, _fs: zeroFs(vit) } }]);
  const ta = raw.prepare('SELECT bp_systolic, emt_signed_off, route, status, station_notes FROM triage WHERE patient_id = ?').get(idOf(pa));
  check(ta.bp_systolic === 182 && ta.emt_signed_off === 1 && ta.route === 'dentist' && ta.status === 'ready' && /From the desk/.test(ta.station_notes || ''),
    'review: two vitals records for one patient — the one with the blood pressure wins over this laptop\'s unsent empty one, and the desk\'s note is kept', JSON.stringify(ta));
  await sync(); await sync();
  const sa = stored(tvUid);
  check(sa && sa.data.bp_systolic === 182 && /From the desk/.test(sa.data.station_notes || ''), 'review: ...and the cloud ends up with both', sa ? JSON.stringify({ bp: sa.data.bp_systolic, notes: sa.data.station_notes }) : 'none');

  // b. Routed to both: the hygienist saves a cleaning here (unsent) as the
  //    dentist's chart arrives from another laptop. Neither is lost.
  const pb = uuid();
  await peer(S, [patientRow(ev, pb, 'DupeChart', 'in_treatment')], 'peerA');
  await sync(); await sync();
  db.saveTreatment(admin, idOf(pb), { cleaning: { prophy: true }, provider_name: 'Hyg' }, false);
  const chart = { fillings: '[{"tooth":"3"},{"tooth":"14"}]', extractions: '[{"tooth":"1"}]', cleaning: '{}', anesthetic: '[{"drug":"Lidocaine"}]', other_procedures: null, clinical_notes: 'Pt tolerated well', provider_name: 'Dr Rivera', provider_signature: null, locked: 0, addenda: '[]', completed_at: null, completed_by_name: null };
  const tbUid = uuid();
  db.applyRemoteRows([{ entity: 'treatment', uid: tbUid, event_uid: null, patient_uid: pb, deleted: 0, updated_at: at(-1) + '@dentistA', data: { ...chart, _fs: zeroFs(chart) } }]);
  const tb = raw.prepare('SELECT fillings, cleaning, clinical_notes FROM treatments WHERE patient_id = ?').get(idOf(pb));
  check(/14/.test(tb.fillings || '') && /prophy/.test(tb.cleaning || '') && tb.clinical_notes === 'Pt tolerated well',
    'review: a hygienist\'s unsent cleaning and a dentist\'s chart from another laptop both survive', JSON.stringify(tb));

  // c. Records held from before v1.15.0 (no field state): their first change
  //    after the update stamps only the fields it changed.
  const pc = uuid();
  await peer(S, [patientRow(ev, pc, 'Held', 'triaged')], 'peerA');
  await sync(); await sync();
  if (hasFieldState()) raw.prepare("DELETE FROM sync_fields WHERE uid = ?").run(pc);       // as held by v1.14
  await sync();                                                       // settled, as it is
  raw.prepare('UPDATE patients SET arrived_at = ?, arrived_by_name = ? WHERE uid = ?').run(new Date().toISOString(), 'Desk', pc);
  await sync(); await sync();
  const sc = stored(pc);
  check(!!(sc && sc.data._fs && typeof sc.data._fs.status === 'string' && sc.data._fs.status < sc.at),
    'review: a record held from before the update, changed once after it, carries the older stamp of every field it did not change', sc ? JSON.stringify({ at: sc.at, fs: sc.data._fs }) : 'none');

  // d. A laptop put back on v1.14 for a while (which keeps no field state), then
  //    forward again: what v1.14 received is not taken for this laptop's edits.
  const v14 = path.join(REPO, 'scripts/syncrig/.versions/11e6e37');
  if (fs.existsSync(path.join(REPO, '.git'))) {
    fs.mkdirSync(v14, { recursive: true });
    for (const f of ['db.js', 'cloud.js']) if (!fs.existsSync(path.join(v14, f))) fs.writeFileSync(path.join(v14, f), execFileSync('git', ['show', `11e6e37:src/main/${f}`], { cwd: REPO }));
    const pd = uuid();
    const tOld = new Date(Date.now() - 10 * 60000).toISOString();
    await peer(S, [patientRow(ev, pd, 'Downgraded', 'triaged', new Date(Date.now() - 20 * 60000).toISOString() + '@peerA')], 'peerA');
    await sync(); await sync();
    try { raw.close(); } catch (_e) { /* closed */ }
    db.close();
    const old = require(path.join(v14, 'db.js'));
    old.init(dataDir);
    old.applyRemoteRows([patientRow(ev, pd, 'Downgraded', 'in_treatment', tOld + '@peerB')]);
    old.close();
    db.init(dataDir);
    raw = new Database(path.join(dataDir, 'caring-hands.db'));
    const fin = patientRow(ev, pd, 'Downgraded', 'completed', new Date().toISOString() + '@peerC');
    fin.data = { ...fin.data, _fs: { status: new Date(Date.now() - 5 * 60000).toISOString() + '@peerC' } };
    db.applyRemoteRows([fin]);
    const sd = raw.prepare('SELECT status FROM patients WHERE uid = ?').get(pd).status;
    check(sd === 'completed', 'review: after a spell on v1.14, a newer change from another laptop is not undone by what v1.14 received', sd);
  }

  // e. A deletion made elsewhere wins over this laptop's own newer, unsent
  //    change — the cloud would never take that change anyway — but a newer
  //    copy that came from another laptop through the cloud (a restore) stays.
  const pe = uuid(), pf = uuid();
  await peer(S, [patientRow(ev, pe, 'DeletedThere', 'triaged'), patientRow(ev, pf, 'RestoredThere', 'triaged', at(6) + '@restorer')], 'peerA');
  await sync(); await sync();
  raw.prepare("UPDATE patients SET status = 'in_treatment', updated_at = ? WHERE uid = ?").run(at(9), pe);
  db.applyRemoteRows([{ entity: 'patient', uid: pe, event_uid: ev, deleted: 1, updated_at: at(3) + '@deleter', data: {} },
    { entity: 'patient', uid: pf, event_uid: ev, deleted: 1, updated_at: at(5) + '@deleter', data: {} }]);
  const keptE = !!raw.prepare('SELECT 1 FROM patients WHERE uid = ?').get(pe), keptF = !!raw.prepare('SELECT 1 FROM patients WHERE uid = ?').get(pf);
  check(!keptE && keptF, 'review: a deletion wins over this laptop\'s own unsent change; a newer copy restored elsewhere stays', JSON.stringify({ ownEditKept: keptE, restoredKept: keptF }));

  // f. Marked a no-show on one laptop while the desk confirms them on another:
  //    they are here.
  const ph = uuid();
  await peer(S, [patientRow(ev, ph, 'NoShowHere', 'checked_in')], 'peerA');
  await sync(); await sync();
  raw.prepare("UPDATE patients SET status = 'no_show', demographics = ?, updated_at = ? WHERE uid = ?").run(JSON.stringify({ no_show_at: new Date().toISOString(), no_show_by_name: 'Reg' }), new Date().toISOString(), ph);
  await sync(); await sync();
  const deskRow = patientRow(ev, ph, 'NoShowHere', 'checked_in', at(10) + '@desk');
  const oldFs2 = {};
  for (const k of ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'demographics', 'medical_history', 'dental_history', 'status', 'created_at']) oldFs2[k] = '2026-01-01T00:00:00.000Z@desk';
  deskRow.data = { ...deskRow.data, arrived_at: at(10), arrived_by_name: 'Desk', _fs: oldFs2 };
  db.applyRemoteRows([deskRow]);
  const hh = raw.prepare('SELECT status, arrived_at, demographics FROM patients WHERE uid = ?').get(ph);
  check(hh.status === 'checked_in' && !!hh.arrived_at && !/no_show_at/.test(hh.demographics || ''),
    'review: a no-show and "They\'re here" at the same moment on two laptops leave the patient here, not an impossible "no-show who is here"', JSON.stringify(hh));

  // g. A laptop whose clock is a year fast moves on only the records it
  //    touched — not every other record, not every other laptop.
  const pi = uuid(), pj = uuid();
  const yearOn = new Date(Date.now() + 365 * 86400000).toISOString() + '@fastlaptop';
  await peer(S, [patientRow(ev, pi, 'Touched', 'checked_in', yearOn), patientRow(ev, pj, 'Untouched', 'checked_in')], 'peerA');
  await sync(); await sync();
  raw.prepare("UPDATE patients SET status = 'triaged', updated_at = ? WHERE uid = ?").run(new Date().toISOString(), pj);
  raw.prepare("UPDATE patients SET status = 'triaged', updated_at = ? WHERE uid = ?").run(new Date().toISOString(), pi);
  await sync(); await sync();
  const sj = stored(pj), si = stored(pi);
  const thisYear = String(new Date().getUTCFullYear());
  check(sj && sj.at.startsWith(thisYear) && sj.data.status === 'triaged' && si && si.at > yearOn && si.data.status === 'triaged',
    'review: a change to a record a fast-clock laptop touched is stamped past it; a change to any other record keeps the real time', JSON.stringify({ untouched: sj && sj.at, touched: si && si.at }));

  // h. Deleting a record that fast laptop touched deletes it in the cloud too.
  db.deletePatient(admin, idOf(pi));
  await sync(); await sync();
  const sdel = stored(pi);
  check(sdel && sdel.deleted === 1, 'review: deleting a record a fast-clock laptop touched reaches the cloud (the deletion used to be stamped older and refused)', sdel ? `deleted=${sdel.deleted} at ${sdel.at}` : 'none');

  // i. "Set active" after a choice made on a laptop whose clock runs an hour fast.
  const ev2 = uuid();
  const fastPick = at(60) + '@fastlaptop';
  await peer(S, [{ ...eventRow(ev2, 'Picked Fast'), updated_at: fastPick, data: { ...eventRow(ev2, 'Picked Fast').data, selected_at: fastPick, active: 1 } }], 'fastlaptop');
  await sync(); await sync();
  const evId1 = raw.prepare('SELECT id FROM events WHERE uid = ?').get(ev).id;
  db.setActiveEvent(admin, evId1);
  await sync(); await sync();
  const activeNow = Number(db.getSetting('active_event_id'));
  const pick = stored(ev);
  check(activeNow === evId1 && pick && String(pick.data.selected_at) > fastPick,
    'review: a clinic chosen here after one chosen on a fast-clock laptop is the clinic — here and, through the cloud, on every laptop', JSON.stringify({ active: activeNow, wanted: evId1, picked: pick && pick.data.selected_at, fastPick }));

  // k. Restoring a record that a laptop with a fast clock deleted: the restore
  //    is stamped past the deletion, so the cloud takes it back.
  const pr = uuid();
  await peer(S, [patientRow(ev, pr, 'Restored', 'triaged')], 'peerA');
  await sync(); await sync();
  const bundle = db.exportClinicBundle(raw.prepare('SELECT id FROM events WHERE uid = ?').get(ev).id);
  await peer(S, [{ entity: 'patient', uid: pr, event_uid: ev, patient_uid: null, deleted: 1, updated_at: new Date(Date.now() + 365 * 86400000).toISOString() + '@fastlaptop', data: {} }], 'fastlaptop');
  await sync(); await sync();
  const goneHere = !raw.prepare('SELECT 1 FROM patients WHERE uid = ?').get(pr);
  db.importClinicBundle(admin, bundle);
  await sync(); await sync();
  const sr = stored(pr);
  check(goneHere && sr && sr.deleted === 0 && sr.data.first_name === 'Restored',
    'review: restoring a record a fast-clock laptop deleted brings it back in the cloud (the restore used to be stamped older and refused)', JSON.stringify({ goneHere, deleted: sr && sr.deleted, at: sr && sr.at }));
  await S.close();

  // j. The "clinic server out of date" warning: only for an old server, a
  //    different one for the SYNC_V2 switch, none for passing errors.
  const settle = async () => { for (let i = 0; i < 40 && (cloud.status().protocol === 'unknown' || (cloud.status().protocol === 'single' && cloud.status().serverVersion == null)); i++) { await sleep(50); await idle(); } };
  const O = await startServer({ workerPath: OLD_WORKER });
  await freshLaptop(O.url); await sync(); await sync(); await settle();
  const so = cloud.status();
  await O.close();
  const K = await startServer({ workerPath: CUR_WORKER, vars: { SYNC_V2: 'off' } });
  await freshLaptop(K.url); await sync(); await sync(); await settle();
  const sk = cloud.status();
  await K.close();
  check(so.serverOutdated === true && so.serverVersion === '1.11.0' && !so.serverSwitchedOff, 'review: the old server is reported out of date, with its version', JSON.stringify({ outdated: so.serverOutdated, version: so.serverVersion }));
  check(sk.serverSwitchedOff === true && !sk.serverOutdated, 'review: a new server with SYNC_V2 off is reported as switched off, not out of date', JSON.stringify({ off: sk.serverSwitchedOff, outdated: sk.serverOutdated }));
}

// ===========================================================================
// 15. The Finish / Delete guard, in the real ipc.js (Electron stood in for).
// ===========================================================================
if (!fs.existsSync(path.join(SRC, 'ipc.js'))) {
  console.log('SKIP the Finish guard lives in ipc.js, which this CLIENT_SRC does not have (copy all of src/main to test a copy of it)');
} else {
  const Module = require('module');
  const handlers = {};
  let dialogHook = null;
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chv2-export-'));
  const fakeElectron = {
    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, shell: {},
    dialog: { showSaveDialog: async () => { if (dialogHook) await dialogHook(); return { canceled: false, filePath: path.join(exportDir, 'clinic.xlsx') }; } },
    BrowserWindow: { getAllWindows: () => [] },
    app: { getVersion: () => '1.14.0', getPath: () => os.tmpdir(), isPackaged: false, on() {}, whenReady: () => Promise.resolve() },
  };
  const origLoad = Module._load;
  Module._load = function (req) { return req === 'electron' ? fakeElectron : origLoad.apply(this, arguments); };
  // A server whose answers the test chooses: how far behind this laptop is,
  // and what the other stations still have to send.
  const answer = { more: false, xMore: false, xLeft: 0, peers: [], delayMs: 0, pulls: 0, pushFail: false, pullFail: false, rows: [], peerAsks: 0 };
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/v1/push' && answer.pushFail) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"push refused"}'); return; }
      if (u.pathname === '/v1/pull' && answer.pullFail) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"ok":false,"proto":2,"error":"pull refused"}'); return; }
      if (u.pathname === '/v1/push') {
        const rows = (JSON.parse(body || '{}').rows || []);
        return send({ ok: true, proto: 2, applied: rows.length, skipped: 0, complete: true, max_rows: 400, results: rows.map(() => 'applied') });
      }
      if (u.pathname === '/v1/pull') {
        answer.pulls++;
        const asked = u.searchParams.get('peers') !== '0';
        if (asked) answer.peerAsks++;
        // Rows to hand out once (an x-ray that reached the cloud just now), and
        // reports whose age advances with the clock, as the real server's do.
        const rowsOut = answer.rows.splice(0);
        const xCursor = String(Math.max(Number(u.searchParams.get('since_x') || 0), ...rowsOut.map((r) => r.seq)));
        const lane = (more, left, cursor = '0') => ({ cursor, more, left, left_exact: true });
        const peersOut = answer.peers.map((p) => (p.atMs ? { ...p, at: new Date(p.atMs).toISOString(), age: Date.now() - p.atMs } : p));
        const out = { ok: true, proto: 2, mode: 'seq', head: '10', instance: 'guard-db-0001', more: answer.more,
          lanes: { e: lane(false, 0), p: lane(false, 0), k: lane(false, 0), x: lane(answer.xMore, answer.xLeft, xCursor) }, ...(asked ? { peers: peersOut } : {}), rows: rowsOut };
        if (answer.delayMs) { setTimeout(() => send(out), answer.delayMs); return undefined; }
        return send(out);
      }
      return send({ ok: true, seq: true });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  await freshLaptop(url);
  const ipc = require(path.join(SRC, 'ipc.js'));
  ipc.register(() => null);
  Module._load = origLoad;
  const call = (ch, payload) => handlers[ch](null, payload);
  const goAheadOf = (pre) => ({ checkedAt: pre.sync.checkedAt, ...((pre.sync.problems || []).length ? { allowIncompleteSync: true, acceptedProblems: pre.sync.problems.map((p) => p.key) } : {}) });
  await call('auth:login', { username: 'admin', password: 'admin' });
  const ev = localClinic('Guarded');
  localPatient('Guarded1');
  db.recordClinicExport(ev.id, { patients: 1, xlsxPath: '/tmp/g.xlsx', backupPath: '/tmp/g.chbak.json' });

  // a. Still downloading, and the cloud is reachable: no override.
  answer.more = true; answer.xMore = true; answer.xLeft = 7;
  await idle(); await sync();
  const pre = (await call('event:preflight', { eventId: ev.id })).data;
  check(pre.sync && pre.sync.blocked === true && pre.sync.imagesBehind === 7, 'guard: Finish knows this laptop is still receiving 7 x-rays', JSON.stringify(pre.sync || {}).slice(0, 120));
  let r = await call('event:finish', { eventId: ev.id });
  check(r.ok === false && /7 x-ray image\(s\).*still arriving/.test(r.error), 'guard: ...and refuses to finish while they arrive', r.error);
  r = await call('event:finish', { eventId: ev.id, allowIncompleteSync: true });
  check(r.ok === false && /still arriving/.test(r.error), '...even when asked to go ahead anyway — it only has to wait');
  r = await call('event:purge', { eventId: ev.id });
  check(r.ok === false && /still arriving/.test(r.error), '...and so does Delete this clinic’s patient data');
  // Behind on chart records only, no images queued: still a wait.
  answer.xMore = false; answer.xLeft = 0;
  await idle(); await sync();
  r = await call('event:finish', { eventId: ev.id });
  check(r.ok === false && /Records from other stations are still arriving/.test(r.error), 'guard: behind on chart records alone (no images) is a wait too', r.error);

  // b. Rows waiting for their patient: refused unless confirmed. Waiting
  //    deletions, and rows known to belong to another clinic, do not count.
  answer.more = false; answer.xMore = false; answer.xLeft = 0;
  await idle(); await sync();
  db.setSyncPending([{ entity: 'xray', uid: uuid(), patient_uid: uuid(), deleted: 0, updated_at: stamp(), data: {} }]);
  r = await call('event:finish', { eventId: ev.id });
  check(r.ok === false && /waiting here for a patient/.test(r.error), 'guard: records waiting for their patient stop Finish', r.error);
  const preOne = (await call('event:preflight', { eventId: ev.id })).data;
  db.setSyncPending([0, 1, 2].map(() => ({ entity: 'xray', uid: uuid(), patient_uid: uuid(), deleted: 0, updated_at: stamp(), data: {} })));
  r = await call('event:finish', { eventId: ev.id, allowIncompleteSync: true, acceptedProblems: (preOne.sync.problems || []).map((p) => (p && p.key) || p) });
  check(r.ok === false && /3 record\(s\)/.test(r.error), 'guard: a go-ahead given for 1 waiting record does not cover 3', r.error);
  db.setSyncPending([
    { entity: 'patient', uid: uuid(), event_uid: 'some-other-clinic', deleted: 0, updated_at: stamp(), data: {} },
    { entity: 'patient', uid: uuid(), event_uid: null, deleted: 1, updated_at: stamp(), data: {} },
  ]);
  const preO = (await call('event:preflight', { eventId: ev.id })).data;
  check(!(preO.sync.problems || []).some((p) => /waiting/.test((p && p.text) || p)), '...but a waiting deletion, or a record of another clinic, does not', JSON.stringify(preO.sync.problems));
  db.setSyncPending([]);

  // c. Another station still has x-rays to send — and the go-ahead covers
  //    only what was shown.
  answer.peers = [{ device: 'desk-2', who: 'Front <desk>', clinical: 0, xrays: 3, bytes: 900000, at: new Date().toISOString() }];
  await idle(); await cloud.syncOnce({ reports: true });
  const pre2 = (await call('event:preflight', { eventId: ev.id })).data;
  check((pre2.sync.problems || []).some((p) => /Front <desk> still has 3 x-ray/.test((p && p.text) || p)), 'guard: Finish names the station still holding unsent x-rays', JSON.stringify(pre2.sync.problems));
  r = await call('event:finish', { eventId: ev.id });
  check(r.ok === false && /Front <desk>/.test(r.error), '...and refuses without confirmation');
  const shown = pre2.sync.problems.map((p) => (p && p.key) || p);
  answer.peers = [{ device: 'desk-2', who: 'Front <desk>', clinical: 0, xrays: 5, bytes: 1500000, at: new Date().toISOString() },
    { device: 'xray-1', who: 'XRAY-LAPTOP', clinical: 0, xrays: 25, bytes: 9e6, at: new Date().toISOString() }];
  await idle(); await cloud.syncOnce({ reports: true }); // the four-second timer picks the new reports up
  r = await call('event:finish', { eventId: ev.id, allowIncompleteSync: true, acceptedProblems: shown });
  check(r.ok === false && /XRAY-LAPTOP still has 25/.test(r.error) && /new since you confirmed/.test(r.error), 'guard: a go-ahead does not cover a problem that appeared after it was given', r.error);

  // d. A sync already running when Finish is pressed: wait for it, then sync.
  answer.peers = [];
  await idle(); await cloud.syncOnce({ reports: true });
  answer.delayMs = 400;
  const flying = cloud.syncOnce();
  await sleep(60);
  answer.peers = [{ device: 'desk-3', who: 'DESK-3', clinical: 0, xrays: 2, bytes: 1, at: new Date().toISOString() }];
  const pullsBefore = answer.pulls;
  r = await call('event:purge', { eventId: ev.id });
  await flying;
  answer.delayMs = 0;
  check(r.ok === false && /DESK-3/.test(r.error) && answer.pulls > pullsBefore, 'guard: with a sync already running, Finish/Delete waits for it and syncs again before deciding', r.ok ? 'it went ahead' : r.error);
  answer.peers = [];
  await idle(); await cloud.syncOnce({ reports: true }); // as the four-second timer would

  // d1. Finish downloads once more right before it removes anything: an x-ray
  //     that reached the cloud after the screen is pulled in, and the export
  //     taken before it no longer counts.
  {
    const evR = localClinic('Race To Finish');
    const pR = localPatient('Racer1');
    db.collectSyncRows(1);
    db.recordClinicExport(evR.id, { patients: 1, xlsxPath: '/tmp/r.xlsx', backupPath: '/tmp/r.chbak.json' });
    await idle(); await sync();
    const preR = (await call('event:preflight', { eventId: evR.id })).data;
    const asksBefore = answer.peerAsks;
    const puR = raw.prepare('SELECT uid FROM patients WHERE id = ?').get(pR.id).uid;
    answer.rows.push({ lane: 'x', seq: 3, ...xrayRow(puR, 8 * 1024) });
    const rr = await call('event:finish', { eventId: evR.id, ...goAheadOf(preR) });
    check(rr.ok === false && /Export .* again/.test(rr.error), 'guard: Finish downloads right before it removes: an x-ray that reached the cloud a moment ago is pulled in, and the export no longer counts', rr.ok ? 'finished' : rr.error);
    check(answer.peerAsks > asksBefore, '...and that last sync asks for the other stations\' reports fresh');
  }

  // d2. A failed UPLOAD is not a reason to refuse: this laptop's own records
  //     are in its own export. A failed DOWNLOAD is, and it can be confirmed.
  const evU = localClinic('Upload Failing');
  localPatient('UpFail1');
  db.recordClinicExport(evU.id, { patients: 1, xlsxPath: '/tmp/u.xlsx', backupPath: '/tmp/u.chbak.json' });
  answer.pushFail = true;
  r = await call('event:finish', { eventId: evU.id });
  answer.pushFail = false;
  check(r.ok === true, 'guard: an upload that keeps failing (downloads fine) does not stop Finish — its records are in this laptop\'s export', r.error || '');
  const evD = localClinic('Download Failing');
  localPatient('DownFail1');
  db.recordClinicExport(evD.id, { patients: 1, xlsxPath: '/tmp/d.xlsx', backupPath: '/tmp/d.chbak.json' });
  answer.pullFail = true;
  const preD = (await call('event:preflight', { eventId: evD.id })).data;
  const keysD = (preD.sync.problems || []).map((p) => p.key);
  check(keysD.includes('sync-failed'), 'guard: a download that fails just before finishing is listed on the Finish screen, so it can be confirmed', JSON.stringify(preD.sync.problems));
  r = await call('event:finish', { eventId: evD.id, allowIncompleteSync: true, acceptedProblems: keysD });
  answer.pullFail = false;
  check(r.ok === true, '...and once confirmed, Finish goes ahead (it used to refuse for ever)', r.error || '');
  // An older version cannot report: say so.
  answer.peers = [{ device: 'old-1', who: 'OLD-DESK', clinical: 0, xrays: 2, bytes: 1, at: new Date().toISOString(), older: true }];
  await idle(); await cloud.syncOnce({ reports: true });
  const preOld = (await call('event:preflight', { eventId: ev.id, sync: false })).data;
  check((preOld.sync.problems || []).some((p) => /OLD-DESK.*older version/.test(p.text)), 'guard: a station put back on an older version is named, and the screen says why its count may be stale', JSON.stringify(preOld.sync.problems));
  // A station holding images the cloud can never take: they are on no other laptop.
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const evUidG = raw.prepare('SELECT uid FROM events WHERE id = ?').get(ev.id).uid;
  const peer = (device, who, min, extra = {}) => ({ device, who, clinical: 0, xrays: 0, stuck: 0, bytes: 0, atMs: Date.now() - min * 60000, ev: evUidG, ...extra });
  answer.peers = [peer('big-1', 'BIG-XRAY', 1, { stuck: 2 }), peer('quiet-1', 'QUIET-DESK', 40), peer('fresh-1', 'FRESH-DESK', 2),
    peer('old-2', '', 3, { older: true, ev: '' }), peer('off-1', 'CLOSED-DESK', 40, { off: 'closed' }), peer('offl-1', 'OFFLINE-DESK', 40, { off: 'offline' }), peer('other-1', 'OTHER-CLINIC', 40, { ev: 'some-other-clinic' }),
    peer('offl-2', 'JUST-OFFLINE', 2, { off: 'offline' }), peer('off-2', 'JUST-CLOSED', 2, { off: 'closed' })];
  await idle(); await cloud.syncOnce({ reports: true });
  const preP = (await call('event:preflight', { eventId: ev.id, sync: false })).data;
  const texts = (preP.sync.problems || []).map((p) => p.text).join(' | ');
  check(/BIG-XRAY holds 2 record\(s\) too large/.test(texts), 'guard: a station holding images the cloud can never take is named — they are on no other laptop', texts);
  check(/QUIET-DESK has not been heard from since/.test(texts) && !/FRESH-DESK/.test(texts), 'guard: a station not heard from for a while is named (it may be working offline), one that checked in just now is not', texts);
  check(/CLOSED-DESK was closed at .* with everything sent — if it was used again since/.test(texts) && /OFFLINE-DESK was switched to run offline at/.test(texts),
    'guard: a station that signed off is still listed, worded for how it went quiet (closed normally, or switched to run offline)', texts);
  check(/JUST-OFFLINE was switched to run offline at/.test(texts) && /JUST-CLOSED was closed at/.test(texts),
    'guard: a station that signed off two minutes ago is listed at once — it will not check in, so there is nothing to wait 15 minutes for', texts);
  check(!/OTHER-CLINIC/.test(texts), 'guard: ...but not one on another clinic', texts);
  check(/a laptop on an older version of the app \(id old-2\) cannot report what it has not sent/.test(texts), 'guard: a laptop on an older version is named as unable to report, with an id to tell it apart', texts);
  // A station about to cross the 15 minutes is judged as of the screen the person confirmed on.
  const evE = localClinic('Edge Clinic');
  localPatient('Edge1');
  db.recordClinicExport(evE.id, { patients: 1, xlsxPath: '/tmp/e.xlsx', backupPath: '/tmp/e.chbak.json' });
  const evEUid = (db.collectSyncRows(1), raw.prepare('SELECT uid FROM events WHERE id = ?').get(evE.id).uid);
  answer.peers = [peer('edge-1', 'EDGE-DESK', 14.98, { ev: evEUid })];
  await idle(); await cloud.syncOnce({ reports: true });
  const preEdge = (await call('event:preflight', { eventId: evE.id, sync: false })).data;
  await sleep(1500);
  await idle(); await sync(); // the four-second timer, while the person reads the dialog
  const shownEdge = (preEdge.sync.problems || []).map((p) => p.key);
  const late = await call('event:finish', { eventId: evE.id, allowIncompleteSync: true, acceptedProblems: shownEdge });
  const onTime = await call('event:finish', { eventId: evE.id, allowIncompleteSync: true, acceptedProblems: shownEdge, checkedAt: preEdge.sync.checkedAt });
  check(late.ok === false && /EDGE-DESK/.test(late.error) && onTime.ok === true, 'guard: a station crossing the 15 minutes between the screen and the go-ahead does not make the go-ahead stale', JSON.stringify({ late: late.ok, onTime: onTime.ok, err: onTime.error || '' }));
  answer.peers = [];
  await idle(); await cloud.syncOnce({ reports: true });
  // A single patient's delete waits while images are arriving, too.
  const evPD = localClinic('Patient Delete');
  const pPD = localPatient('DeleteOne');
  answer.more = true; answer.xMore = true; answer.xLeft = 4;
  await idle(); await sync();
  r = await call('patients:delete', pPD.id);
  check(r.ok === false && /still arriving/.test(r.error), 'guard: deleting a patient waits while x-ray images are still arriving', r.error);
  answer.more = false; answer.xMore = false; answer.xLeft = 0;
  await idle(); await sync();
  r = await call('patients:delete', pPD.id);
  check(r.ok === true, '...and goes ahead once they are here', r.error || '');
  void evPD;
  // Deleting a clinic that still has patients waits while records arrive, too.
  const evDel = localClinic('Delete Me');
  localPatient('DeleteMe1');
  answer.more = true; answer.xMore = true; answer.xLeft = 3;
  await idle(); await sync();
  r = await call('events:delete', { id: evDel.id, force: true });
  check(r.ok === false && /still arriving/.test(r.error), 'guard: deleting a clinic with patients waits while records are still arriving', r.error);
  answer.more = false; answer.xMore = false; answer.xLeft = 0;
  answer.peers = [peer('quiet-del', 'QUIET-AT-DELETE', 40, { ev: (db.collectSyncRows(1), raw.prepare('SELECT uid FROM events WHERE id = ?').get(evDel.id).uid) })];
  await idle(); await cloud.syncOnce({ reports: true });
  r = await call('events:delete', { id: evDel.id, force: true });
  check(r.ok === false && /QUIET-AT-DELETE/.test(r.error) && /deleting deletes it/.test(r.error), 'guard: deleting a clinic names a quiet station of it, worded for deleting', r.error);
  const preDel = (await call('event:preflight', { eventId: evDel.id, sync: false, action: 'deleting' })).data;
  r = await call('events:delete', { id: evDel.id, force: true, allowIncompleteSync: true, acceptedProblems: preDel.sync.problems.map((p) => p.key), checkedAt: preDel.sync.checkedAt });
  answer.peers = [];
  check(r.ok === true, '...and goes ahead once confirmed', r.error || '');

  // e. The cloud cannot be reached.
  await new Promise((r2) => srv.close(r2));
  cloud._resetTuning(); // forget the last good contact, as a restart would
  r = await call('event:finish', { eventId: ev.id });
  check(r.ok === false && /has not reached the clinic cloud/.test(r.error), 'guard: a laptop that cannot reach the cloud must confirm before finishing', r.error);
  const preU = (await call('event:preflight', { eventId: ev.id })).data;

  // f. Delete patient data: the same export interlock as Finish.
  db.setSetting('sync_arrivals_event_' + ev.id, String(db.syncArrivals(ev.id) + 4)); // four rows reached this laptop after the export
  r = await call('event:purge', { eventId: ev.id, allowIncompleteSync: true, acceptedProblems: preU.sync.problems.map((p) => (p && p.key) || p) });
  check(r.ok === false && /Export again before deleting — 4 record/.test(r.error), 'guard: Delete patient data refuses when records arrived after the export', r.error);
  db.recordClinicExport(ev.id, { patients: 1, xlsxPath: '/tmp/g2.xlsx', backupPath: '/tmp/g2.chbak.json' });
  r = await call('event:finish', { eventId: ev.id, allowIncompleteSync: true, acceptedProblems: preU.sync.problems.map((p) => String((p && p.key) || p).replace(/^unreachable$/, 'sync-failed')) });
  check(r.ok === true && r.data && r.data.removed === 1, 'guard: ...and once confirmed (and exported again), Finish goes ahead — a go-ahead for a failed download also covers the cloud going out of reach a minute later', JSON.stringify(r).slice(0, 160));

  // g. Running offline by choice: fine for a clinic this laptop holds alone...
  const ev2 = localClinic('Offline Clinic');
  localPatient('Offline1');
  db.recordClinicExport(ev2.id, { patients: 1, xlsxPath: '/tmp/o.xlsx', backupPath: '/tmp/o.chbak.json' });
  db.setSyncMeta({ mode: 'offline' });
  r = await call('event:finish', { eventId: ev2.id });
  check(r.ok === true, 'guard: a clinic running offline by choice finishes without being asked about the cloud', r.error || '');
  // ...but not for one other stations have been adding to.
  const ev3 = localClinic('Was Shared');
  localPatient('Shared1');
  db.setSetting('sync_arrivals_event_' + ev3.id, '6');
  db.recordClinicExport(ev3.id, { patients: 1, xlsxPath: '/tmp/s.xlsx', backupPath: '/tmp/s.chbak.json' });
  r = await call('event:finish', { eventId: ev3.id });
  check(r.ok === false && /set to run offline, but other stations have been adding/.test(r.error), 'guard: switched offline mid-clinic, a laptop that shared the clinic must still confirm', r.error);
  r = await call('event:finish', { eventId: ev3.id, allowIncompleteSync: true, acceptedProblems: ['offline-shared'] });
  check(r.ok === true, '...and can, once confirmed', r.error || '');

  // i. A clinic cloud that cannot tell this laptop about the other stations
  //    (older than v1.14): Finish says so, rather than read silence as "all sent".
  {
    const oldSrv = await startServer({ workerPath: OLD_WORKER });
    await freshLaptop(oldSrv.url); // a laptop that has only ever known this server
    await call('auth:login', { username: 'admin', password: 'admin' });
    const evN = localClinic('No Reports');
    await sync(); await sync();
    const preN = (await call('event:preflight', { eventId: evN.id, sync: false })).data;
    check((preN.sync.problems || []).some((p) => p.key === 'no-reports'), 'guard: on a clinic cloud that does not report the other stations, Finish says so and asks to check them', JSON.stringify(preN.sync.problems));
    db.setSyncMeta({ mode: 'offline' });
    await oldSrv.close();
  }

  // h. The export counts what had arrived when its file was built: a row that
  //    syncs in while the save dialog is open is not in that file.
  const ev4 = localClinic('Export Dialog');
  const p4 = localPatient('Dialog1');
  db.collectSyncRows(1); // gives every row its uid, as the first sync would
  const pu4 = raw.prepare('SELECT uid FROM patients WHERE id = ?').get(p4.id).uid;
  let hookResult = null;
  dialogHook = async () => { hookResult = db.applyRemoteRows([xrayRow(pu4, 10 * 1024)]); };
  const exp = await call('export:clinic', { eventId: ev4.id });
  dialogHook = null;
  const pre4 = db.finishPreflight(ev4.id);
  check(exp.ok === true && pre4.arrivals_since_export === 1 && pre4.needs_export === true, 'export: an x-ray that synced in while the save dialog was open is known to be missing from that file', exp.ok ? JSON.stringify({ since: pre4.arrivals_since_export, arrivals: db.syncArrivals(ev4.id), xrays: db.listXrays(p4.id).length, hook: hookResult && { applied: hookResult.applied, skipped: hookResult.skipped, deferred: hookResult.deferred } }) : exp.error);
}

if (cloud) cloud.stop();
try { raw.close(); } catch (_e) { /* closed */ }
try { db.close(); } catch (_e) { /* closed */ }
console.log(`\n=== ${passed + failed} checks: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
