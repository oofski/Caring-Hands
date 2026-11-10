#!/usr/bin/env node
// The sync rig: real copies of the app (db.js + cloud.js, any version from git)
// syncing through the real worker (any version from git) over HTTP, on real
// SQLite, with throttled clinic-grade links and injected failures.
//
// It exists because the worst bug this app has shipped — a check-out taking 15
// minutes to reach the other laptops at a clinic with 200+ x-rays — could not
// be seen in any unit test and could only be fixed once it was reproduced.
//
//   node scripts/syncrig/run.mjs                 # every scenario, full size
//   node scripts/syncrig/run.mjs --quick         # smaller, for routine checks
//   node scripts/syncrig/run.mjs catchup poison  # just these
//   node scripts/syncrig/run.mjs --json out.json # machine-readable results
//
// HARD checks are data safety and convergence: a failure exits non-zero.
// SOFT checks are latency targets: reported, and fail the run only with
// --strict. Old versions are expected to miss some soft targets; that is the
// point of measuring them.

import { fork, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { startServer, KEY } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const QUICK = flag('--quick');
const STRICT = flag('--strict');
const JSON_OUT = opt('--json', null);
// Run the scenarios on a given app / worker version: 'current', a name from
// VERSIONS, or any git ref (e.g. --app 921cbfa to replay an old bug).
const APP = opt('--app', 'current');
const WORKER = opt('--worker', 'current');
const WANT = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--json', '--app', '--worker'].includes(argv[i - 1])));

const MB = (b) => (b / 1048576).toFixed(1) + 'MB';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function record(scenario, name, ok, { hard = true, detail = '' } = {}) {
  results.push({ scenario, name, ok: !!ok, hard, detail });
  const tag = ok ? 'PASS' : (hard ? 'FAIL' : 'WARN');
  console.log(`  ${tag} ${name}${detail ? ' — ' + detail : ''}`);
}

// ---------------------------------------------------------------------------
// Versions from git: old app versions and old workers, side by side.
// ---------------------------------------------------------------------------
export const VERSIONS = {
  // app versions (src/main) — the last commit of each release
  'app-1.12.0': 'c29c6ab',
  'app-1.13.0': '1f8c3c2',
  // the worker as clinics have it deployed today (unchanged since v1.11.0)
  'worker-1.11.0': '1f8c3c2',
};
function extract(ref, files) {
  // Inside the repo so the extracted db.js finds node_modules by walking up.
  const dir = path.join(HERE, '.versions', ref);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const out = path.join(dir, path.basename(f));
    if (!fs.existsSync(out)) fs.writeFileSync(out, execFileSync('git', ['show', `${ref}:${f}`], { cwd: REPO }));
  }
  return dir;
}
const refOf = (v) => VERSIONS[v] || v;
const appSrc = (v) => (v === 'current' ? path.join(REPO, 'src/main') : extract(refOf(v), ['src/main/db.js', 'src/main/cloud.js']));
const workerPath = (v) => (v === 'current' ? path.join(REPO, 'cloud/worker.js') : path.join(extract(refOf(v), ['cloud/worker.js']), 'worker.js'));

// ---------------------------------------------------------------------------
// A fleet of laptops on one server.
// ---------------------------------------------------------------------------
async function fleet(server, spec) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syncrig-'));
  const kids = {};
  let nextId = 1;
  const pending = new Map();
  for (const [name, laptop] of Object.entries(spec)) {
    // A version, or { app, skewMs } for a laptop whose clock is wrong.
    const { app: version, skewMs = 0 } = typeof laptop === 'object' ? laptop : { app: laptop };
    await new Promise((resolve, reject) => {
      const k = fork(path.join(HERE, 'laptop.cjs'), [name, path.join(root, name), server.url, KEY], {
        env: { ...process.env, RIG_SRC: appSrc(version), RIG_CLOCK_SKEW_MS: String(skewMs) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      kids[name] = k;
      k.on('message', (m) => {
        if (m.ready) return resolve();
        const p = pending.get(m.id); pending.delete(m.id);
        if (!p) return;
        if (m.err) p.reject(new Error(`${name}: ${m.err}`)); else p.resolve(m.res);
      });
      k.on('exit', (c) => { if (c) reject(new Error(`${name} exited ${c}`)); });
    });
  }
  const call = (n, cmd, args) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    kids[n].send({ id, cmd, args });
  });
  return {
    call,
    names: Object.keys(spec),
    async syncAll(times = 1) { for (let t = 0; t < times; t++) for (const n of Object.keys(spec)) await call(n, 'sync'); },
    // Sync `who` until `first` reads `want`. Returns cycles, ms, and how many
    // cycles reported an error (a timeout, or anything else).
    async until(who, first, want, { maxCycles = 40, maxMs = 15 * 60000 } = {}) {
      const t0 = Date.now();
      let errors = 0;
      for (let c = 1; c <= maxCycles; c++) {
        const s = await call(who, 'sync');
        if (s.r && s.r.ok === false && !s.r.busy && !s.r.skipped) errors++;
        const st = (await call(who, 'status', { first })).status;
        if (st === want) return { ok: true, cycles: c, ms: Date.now() - t0, errors };
        if (Date.now() - t0 > maxMs) break;
      }
      return { ok: false, cycles: maxCycles, ms: Date.now() - t0, errors };
    },
    async close() { for (const k of Object.values(kids)) k.kill(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

// Start a clinic on the first laptop, give it patients through vitals, and get
// every laptop onto it.
async function setup(f, patients = 40) {
  const [first] = f.names;
  await f.call(first, 'makeClinic', { name: 'Rig Clinic' });
  await f.call(first, 'createPatients', { prefix: 'P', n: patients });
  await f.syncAll(2);
  for (const n of f.names) await f.call(n, 'adoptClinic');
  await f.syncAll(1);
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
const SCENARIOS = {};

// Laptops that are keeping up: a status change should be visible on the next
// sync of any other laptop.
SCENARIOS.baseline = async ({ worker = WORKER, app = APP } = {}) => {
  const tag = `baseline[${app} on ${worker}]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { X: app, C: app, O: app });
  try {
    await setup(f, 6);
    await f.call('X', 'complete', { first: 'P01' }); await f.call('X', 'sync');
    const c = await f.until('C', 'P01', 'completed', { maxCycles: 3 });
    record(tag, 'a completed visit reaches the check-out laptop', c.ok, { detail: `${c.cycles} cycle(s), ${c.ms}ms` });
    record(tag, '...on its next sync', c.ok && c.cycles === 1, { hard: false });
    await f.call('C', 'dismiss', { first: 'P01' }); await f.call('C', 'sync');
    for (const n of ['X', 'O']) {
      const r = await f.until(n, 'P01', 'dismissed', { maxCycles: 3 });
      record(tag, `the check-out reaches ${n}`, r.ok, { detail: `${r.cycles} cycle(s), ${r.ms}ms` });
      record(tag, `...on its next sync (${n})`, r.ok && r.cycles === 1, { hard: false });
    }
  } finally { await f.close(); await server.close(); }
};

// One laptop has fallen far behind (asleep, wifi down, restarted) while the
// clinic took hundreds of x-rays. Then a patient is checked out. How long until
// that laptop sees the check-out — and does it end up with everything?
SCENARIOS.catchup = async ({ worker = WORKER, app = APP, xrays = QUICK ? 60 : 200, kb = 300, down = 20, up = 5, targetCycles = 2 } = {}) => {
  const tag = `catchup[${app} on ${worker}, ${xrays} x-rays, ${down}/${up} Mbit]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { X: app, C: app, O: app });
  try {
    await setup(f, 40);
    for (let i = 0; i < xrays; i += 10) {
      await f.call('X', 'addXrays', { first: ['P01', 'P02', 'P03', 'P04', 'P05'], count: Math.min(10, xrays - i), bytes: kb * 1024 });
      await f.call('X', 'sync'); await f.call('C', 'sync');
    }
    await f.call('X', 'complete', { first: 'P39' }); await f.call('X', 'sync');
    await f.call('C', 'sync'); await f.call('C', 'dismiss', { first: 'P39' }); await f.call('C', 'sync');
    server.setOpts({ downBps: down * 125000, upBps: up * 125000 });
    const r = await f.until('O', 'P39', 'dismissed', { maxCycles: 40 });
    record(tag, 'the far-behind laptop sees the check-out', r.ok, { detail: `${r.cycles} cycle(s), ${(r.ms / 1000).toFixed(1)}s, ${r.errors} failed cycle(s)` });
    record(tag, `...within ${targetCycles} cycle(s)`, r.ok && r.cycles <= targetCycles, { hard: false, detail: `${r.cycles}` });
    server.clearLinks();
    // Convergence. First let X finish sending: on a busy chair the x-ray laptop
    // can still be uploading its own backlog, and O can only hold what the
    // server has. Then O must hold everything X holds.
    let sendCycles = 0;
    for (; sendCycles < 80 && (await f.call('X', 'dirty')).rows > 0; sendCycles++) await f.call('X', 'sync');
    record(tag, 'the x-ray laptop finishes sending its backlog', (await f.call('X', 'dirty')).rows === 0, { detail: `${sendCycles} more cycle(s) after the check-out` });
    const same = (a, b) => ['patients', 'withVitals', 'consents', 'treatments', 'xrays'].every((k) => a[k] === b[k]);
    for (let i = 0; i < 40; i++) {
      await f.call('O', 'sync');
      if (same(await f.call('X', 'counts'), await f.call('O', 'counts'))) break;
    }
    const [x, o] = [await f.call('X', 'counts'), await f.call('O', 'counts')];
    record(tag, 'the far-behind laptop then holds every patient, vital sign, consent, treatment and x-ray', same(x, o),
      { detail: `X ${JSON.stringify(x)} / O ${JSON.stringify(o)}` });
  } finally { await f.close(); await server.close(); }
};

// The laptop taking the x-rays was offline, took 60 of them, finished a visit,
// and comes back on a poor uplink. Does the finished visit get out first?
SCENARIOS.xraylaptop = async ({ worker = WORKER, app = APP, xrays = QUICK ? 30 : 60, up = 5 } = {}) => {
  const tag = `xraylaptop[${app} on ${worker}, ${xrays} x-rays, ${up} Mbit up]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { X: app, C: app });
  try {
    await setup(f, 40);
    await f.call('X', 'addXrays', { first: ['P10', 'P11'], count: xrays, bytes: 300 * 1024 });
    await f.call('X', 'complete', { first: 'P37' });
    server.setLink('X', { upBps: up * 125000, downBps: 20 * 125000 });
    const s1 = await f.call('X', 'sync');
    const onServer = (server.serverPatient('P37') || {}).status;
    record(tag, 'the finished visit is on the server after the first sync', onServer === 'completed', { hard: false, detail: `${onServer}, ${s1.ms}ms` });
    let ok = onServer === 'completed';
    for (let i = 0; i < 5 && !ok; i++) { await f.call('X', 'sync'); ok = (server.serverPatient('P37') || {}).status === 'completed'; }
    record(tag, 'the finished visit reaches the server', ok);
    const c = await f.until('C', 'P37', 'completed', { maxCycles: 4 });
    record(tag, '...and the check-out laptop', c.ok, { detail: `${c.cycles} cycle(s)` });
  } finally { await f.close(); await server.close(); }
};

// An image bigger than the cloud can store, saved by an older version. It must
// not stop anything else from syncing.
SCENARIOS.poison = async ({ worker = WORKER, app = APP } = {}) => {
  const tag = `poison[${app} on ${worker}]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker), d1: { maxValueBytes: 2000000 } });
  const f = await fleet(server, { X: app, C: app });
  try {
    await setup(f, 6);
    await f.call('X', 'addLegacyXray', { first: 'P01', bytes: 1600 * 1024 });
    await f.call('X', 'addXrays', { first: 'P02', count: 3, bytes: 200 * 1024 });
    await f.call('X', 'complete', { first: 'P03' });
    for (let i = 0; i < 4; i++) await f.call('X', 'sync');
    const c = await f.until('C', 'P03', 'completed', { maxCycles: 3 });
    record(tag, 'a visit finished on the laptop holding the oversized image still reaches the others', c.ok);
    const cx = await f.call('C', 'counts');
    record(tag, 'the ordinary x-rays behind the oversized one still reach the others', cx.xrays >= 3, { detail: `C holds ${cx.xrays} x-ray(s)` });
  } finally { await f.close(); await server.close(); }
};

// A page fails half-way through a catch-up. Nothing may be lost — the v1.13.0
// review's blocker: vitals that arrived before their patient were dropped.
SCENARIOS.orphans = async ({ worker = WORKER, app = APP } = {}) => {
  const tag = `orphans[${app} on ${worker}]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { X: app, O: app });
  try {
    await setup(f, 6);
    // O falls behind while the clinic runs. Patients are checked in, x-rayed,
    // treated, then CHECKED OUT — and a check-out re-sends only the patient row,
    // which the server re-sequences behind that patient's vitals, consents,
    // treatment and x-rays. So during O's catch-up every one of those children
    // arrives BEFORE its patient: orphans, carried between pages. This is the
    // ordinary shape of a clinic day, not a contrivance.
    await f.call('X', 'createPatients', { prefix: 'Q', n: 40 });
    await f.call('X', 'addXrays', { first: ['Q01', 'Q02', 'Q03'], count: 21, bytes: 120 * 1024 });
    for (let i = 0; i < 40; i++) await f.call('X', 'complete', { first: `Q${String(i).padStart(2, '0')}` });
    await f.call('X', 'sync'); await f.call('X', 'sync'); await f.call('X', 'sync');
    for (let i = 0; i < 40; i++) await f.call('X', 'dismiss', { first: `Q${String(i).padStart(2, '0')}` });
    await f.call('X', 'sync'); await f.call('X', 'sync');
    server.failNextPulls(1, 'O', 1); // the SECOND page O asks for fails
    for (let i = 0; i < 15; i++) await f.call('O', 'sync');
    const [x, o] = [await f.call('X', 'counts'), await f.call('O', 'counts')];
    const same = ['patients', 'withVitals', 'consents', 'treatments', 'xrays'].every((k) => x[k] === o[k]);
    record(tag, 'after a failed page mid-catch-up, every patient arrives with their vitals, consents, treatment and x-rays', same,
      { detail: `X ${JSON.stringify(x)} / O ${JSON.stringify(o)}` });
  } finally { await f.close(); await server.close(); }
};

// A laptop that has just pushed its own x-rays should not download them again.
SCENARIOS.echo = async ({ worker = WORKER, app = APP } = {}) => {
  const tag = `echo[${app} on ${worker}]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { X: app, C: app });
  try {
    await setup(f, 6);
    await f.call('X', 'sync');
    const before = await f.call('X', 'meters');
    await f.call('X', 'addXrays', { first: 'P01', count: 20, bytes: 300 * 1024 });
    for (let i = 0; i < 6; i++) await f.call('X', 'sync');
    const after = await f.call('X', 'meters');
    const pushed = after.uploaded - before.uploaded, pulledBack = after.downloaded - before.downloaded;
    record(tag, 'the x-ray laptop does not download its own images back', pulledBack < pushed * 0.1, { hard: false, detail: `uploaded ${MB(pushed)}, downloaded ${MB(pulledBack)}` });
    const c = await f.call('C', 'counts');
    for (let i = 0; i < 8 && c.xrays < 20; i++) { await f.call('C', 'sync'); Object.assign(c, await f.call('C', 'counts')); }
    record(tag, '...while every other laptop still receives them', c.xrays >= 20, { detail: `C holds ${c.xrays}` });
  } finally { await f.close(); await server.close(); }
};

// The Workers free plan allows a limited number of D1 statements per request.
SCENARIOS.freeplan = async ({ worker = WORKER, app = APP, maxQueries = 50 } = {}) => {
  const tag = `freeplan[${app} on ${worker}, ${maxQueries} statements/request]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { X: app, C: app });
  try {
    await setup(f, 4);
    server.DB.setLimits({ maxQueries });
    await f.call('X', 'createPatients', { prefix: 'F', n: 60 });
    await f.call('X', 'complete', { first: 'F59' });
    let ok = false;
    for (let i = 0; i < 20 && !ok; i++) { await f.call('X', 'sync'); ok = (server.serverPatient('F59') || {}).status === 'completed'; }
    record(tag, 'a 120-row backlog gets through within the per-request statement limit', ok, { hard: false });
  } finally { await f.close(); await server.close(); }
};

// Mixed fleets: laptops on different app versions, on the old and new worker.
SCENARIOS.compat = async () => {
  for (const worker of ['worker-1.11.0', 'current']) {
    const tag = `compat[1.12.0 + 1.13.0 + current, on ${worker}]`;
    console.log(`\n# ${tag}`);
    const server = await startServer({ workerPath: workerPath(worker) });
    const f = await fleet(server, { A: 'app-1.12.0', B: 'app-1.13.0', C: 'current' });
    try {
      await setup(f, 6);
      await f.call('A', 'complete', { first: 'P01' }); await f.call('A', 'sync');
      await f.call('B', 'addXrays', { first: 'P02', count: 3, bytes: 150 * 1024 }); await f.call('B', 'sync');
      await f.call('C', 'sync');
      await f.call('C', 'dismiss', { first: 'P01' }); await f.call('C', 'sync');
      for (const n of ['A', 'B']) {
        const r = await f.until(n, 'P01', 'dismissed', { maxCycles: 3 });
        record(tag, `${n} sees a check-out made on the current version`, r.ok, { detail: `${r.cycles} cycle(s)` });
      }
      for (const n of ['A', 'C']) {
        let got = 0;
        for (let i = 0; i < 4 && got < 3; i++) { await f.call(n, 'sync'); got = (await f.call(n, 'chart', { first: 'P02' })).xrays; }
        record(tag, `${n} receives x-rays taken on 1.13.0`, got === 3, { detail: `${got}` });
      }
      const r = await f.until('C', 'P01', 'dismissed', { maxCycles: 2 });
      record(tag, 'the current version sees its own check-out after syncing', r.ok);
    } finally { await f.close(); await server.close(); }
  }
};

// The clinic pastes the new worker over the old one mid-day — and might paste
// the old one back. Laptops on the new and old app keep working throughout,
// lose nothing, and end up holding the same clinic.
SCENARIOS.swap = async () => {
  const tag = `swap[current → worker-1.11.0 → current, laptops ${APP} + 1.13.0]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath('current') });
  const f = await fleet(server, { N: APP, O: 'app-1.13.0', M: APP });
  const sane = async (when) => {
    // A lane cursor past the server's own counter could never be caught up.
    const head = server.head();
    for (const n of ['N', 'M']) {
      const s = (await f.call(n, 'sync')).settings || {};
      const L = s.cloud_lanes ? JSON.parse(s.cloud_lanes) : null;
      const top = L ? Math.max(L.e, L.p, L.k, L.x) : Number(s.cursor || 0);
      if (!(top <= server.head())) record(tag, `${n}'s cursors stay within the server's counter (${when})`, false, { detail: `${JSON.stringify(L)} head ${head}` });
    }
  };
  try {
    await setup(f, 10);
    await f.call('N', 'addXrays', { first: ['P01'], count: 4, bytes: 120 * 1024 });
    await f.call('N', 'complete', { first: 'P02' });
    await f.call('O', 'complete', { first: 'P03' });
    await f.syncAll(2);
    await sane('before the swap');
    // Roll back to the worker clinics have today, in the middle of the day.
    await server.swapWorker(workerPath('worker-1.11.0'));
    await f.call('O', 'retooth', { first: 'P01', tooth: '17' }); // an edit of an image N took
    await f.call('N', 'dismiss', { first: 'P02' });
    await f.call('M', 'createPatients', { prefix: 'R', n: 5 });
    await f.call('O', 'addXrays', { first: ['P05'], count: 2, bytes: 120 * 1024 });
    // N is offline for all of this (its lid is shut), and learns of O's edit
    // only after the new worker is back. (The old worker stores rows with
    // INSERT OR REPLACE, which clears the new worker's origin and size columns,
    // so a row it rewrote can never come back to N as N's own stub.)
    for (let i = 0; i < 3; i++) { await f.call('O', 'sync'); await f.call('M', 'sync'); }
    await sane('on the old worker');
    // And forward again.
    await server.swapWorker(workerPath('current'));
    await f.call('O', 'dismiss', { first: 'P03' });
    await f.call('M', 'complete', { first: 'R02' });
    for (let i = 0; i < 4; i++) await f.syncAll(1);
    await sane('after swapping back');
    const keys = ['patients', 'withVitals', 'consents', 'treatments', 'xrays'];
    const c = {};
    for (const n of f.names) c[n] = await f.call(n, 'counts');
    const same = f.names.every((n) => keys.every((k) => c[n][k] === c.N[k]));
    record(tag, 'every laptop ends up holding the same clinic', same, { detail: f.names.map((n) => `${n} ${JSON.stringify(c[n])}`).join(' / ') });
    record(tag, '...with nothing lost', c.N.patients === 15 && c.N.xrays === 6 && c.N.treatments === 3, { detail: JSON.stringify(c.N) });
    for (const [first, want] of [['P02', 'dismissed'], ['P03', 'dismissed'], ['R02', 'completed']]) {
      const got = await Promise.all(f.names.map(async (n) => (await f.call(n, 'status', { first })).status));
      record(tag, `${first} reads ${want} on every laptop`, got.every((g) => g === want), { detail: got.join(',') });
    }
    // O changed an image N took, while the old worker was in place.
    const t = await Promise.all(f.names.map(async (n) => (await f.call(n, 'teeth', { first: 'P01' })).teeth.slice().sort().join('|')));
    record(tag, 'an edit made on the old worker to an image another laptop took reaches that laptop', t.every((x) => x === t[1]) && t[0].includes('17'), { detail: t.join(' / ') });
  } finally { await f.close(); await server.close(); }
};

// ---------------------------------------------------------------------------
// The Eugene clinic (Nov 2026): patients sent on from vitals who never reached
// the dentist's or hygienist's screen, and finished visits that never reached
// check-out — while the laptop that sent them still showed them as sent.
// Two ways it happens, both checked here on the current worker and the one
// clinics may still have:
//   a laptop whose clock is wrong — its stamps beat later edits made elsewhere;
//   a laptop that is behind — it changes one thing about a patient (the front
//   desk's "They're here") and its stale copy of everything else wins.
SCENARIOS.eugene = async ({ worker = WORKER, app = APP } = {}) => {
  const tag = `eugene[${app} on ${worker}]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  // The front desk's clock and the hygienist's run 20 minutes fast.
  const f = await fleet(server, { desk: { app, skewMs: 20 * 60000 }, vitals: app, dentist: app, hyg: { app, skewMs: 20 * 60000 }, checkout: app });
  const stations = ['desk', 'vitals', 'dentist', 'hyg', 'checkout'];
  const everywhere = async (first, want, label) => {
    const got = {};
    for (const n of stations) got[n] = await f.call(n, 'record', { first });
    const bad = stations.filter((n) => !want(got[n]));
    record(tag, label, bad.length === 0, { detail: bad.length ? bad.map((n) => `${n} ${JSON.stringify(got[n])}`).join(' / ') : '' });
    return got;
  };
  const listed = async (station, queue, first) => (await f.call(station, 'queues'))[queue].includes(first);
  try {
    await f.call('desk', 'makeClinic', { name: 'Eugene Fairgrounds' });
    await f.syncAll(2);
    for (const n of stations) await f.call(n, 'adoptClinic');

    try {
      // 1. The desk (clock fast) checks a patient in and confirms them; vitals
      //    sends them to the dentist a few minutes later (real time).
      await f.call('desk', 'checkin', { first: 'E01' });
      await f.call('desk', 'arrive', { first: 'E01' });
      await f.syncAll(2);
      await f.call('vitals', 'vitalsRoute', { first: 'E01', route: 'dentist' });
      await f.syncAll(3);
      record(tag, 'clock: a patient sent to the dentist reaches the dentist\'s screen though the front desk\'s clock runs 20 min fast', await listed('dentist', 'dentist', 'E01'));
      await everywhere('E01', (r) => r && r.status === 'triaged' && r.bp === 128 && r.signedOff, 'clock: ...and every laptop holds the vitals and "sent to the dentist"');
    } catch (e) { record(tag, 'step ran: 1. The desk (clock fast) checks a patient in and confirms…', false, { detail: e.message }); }

    try {
      // 2. Check-out: the hygienist (clock fast) saves a cleaning, then the
      //    patient goes to the dentist, who finishes the visit.
      await f.call('desk', 'checkin', { first: 'E02', visit: 'cleaning' });
      await f.syncAll(2);
      await f.call('vitals', 'vitalsRoute', { first: 'E02', route: 'hygienist' });
      await f.syncAll(2);
      await f.call('hyg', 'cleaning', { first: 'E02' });
      await f.call('hyg', 'route', { first: 'E02', route: 'dentist' });
      await f.syncAll(2);
      await f.call('dentist', 'finishVisit', { first: 'E02' });
      await f.syncAll(3);
      record(tag, 'clock: a visit the dentist finished reaches check-out though the hygienist\'s clock runs 20 min fast', await listed('checkout', 'checkout', 'E02'));
      await everywhere('E02', (r) => r && r.status === 'completed' && r.cleaning && r.fillings === 1, 'clock: ...with the cleaning and the filling on every laptop');
    } catch (e) { record(tag, 'step ran: 2. Check-out: the hygienist (clock fast) saves a cleaning…', false, { detail: e.message }); }

    try {
      // 3. The desk falls behind (wifi): vitals sends a patient on, and only
      //    then does the desk — still showing them as waiting — press "They're
      //    here". No clock is involved: vitals' and the dentist's are right.
      await f.call('desk', 'checkin', { first: 'E03' });
      await f.syncAll(2);
      await f.call('vitals', 'vitalsRoute', { first: 'E03', route: 'dentist', bp: 131 });
      for (const n of ['vitals', 'dentist', 'hyg', 'checkout']) await f.call(n, 'sync');
      await f.call('desk', 'arrive', { first: 'E03' });   // the desk has not synced since
      await f.syncAll(3);
      record(tag, 'lag: a patient vitals sent on stays on the dentist\'s screen after a lagging front desk confirms them', await listed('dentist', 'dentist', 'E03'));
      await everywhere('E03', (r) => r && r.status === 'triaged' && r.bp === 131 && r.arrived, 'lag: ...and every laptop holds both the vitals and the arrival');
    } catch (e) { record(tag, 'step ran: 3. The desk falls behind (wifi): vitals sends a patient o…', false, { detail: e.message }); }

    try {
      // 4. The desk, behind again, starts the patient's vitals record with a
      //    note, while vitals starts its own with the blood pressure: two
      //    records for one patient. Neither the note nor the vitals is lost.
      await f.call('desk', 'checkin', { first: 'E04' });
      await f.syncAll(2);
      await f.call('desk', 'note', { first: 'E04', text: 'Anxious about needles' });
      await f.call('vitals', 'vitalsRoute', { first: 'E04', route: 'dentist', bp: 140 });
      await f.call('vitals', 'note', { first: 'E04', text: 'Took aspirin today' });
      await f.syncAll(4);
      record(tag, 'lag: a patient both the desk and vitals started a record for reaches the dentist', await listed('dentist', 'dentist', 'E04'));
      await everywhere('E04', (r) => r && r.status === 'triaged' && r.bp === 140 && r.notes.length === 2, 'lag: ...with the vitals and both stations\' notes on every laptop');
    } catch (e) { record(tag, 'step ran: 4. The desk, behind again, starts the patients vitals re…', false, { detail: e.message }); }

    // 5. Every laptop holds exactly the same thing for every patient.
    const all = {};
    for (const n of stations) all[n] = JSON.stringify(await Promise.all(['E01', 'E02', 'E03', 'E04'].map((first) => f.call(n, 'record', { first }))));
    record(tag, 'every laptop ends up holding the same records', stations.every((n) => all[n] === all.desk), { detail: stations.filter((n) => all[n] !== all.desk).map((n) => `${n} differs: ${all[n]}`).join(' / ') });
  } finally { await f.close(); await server.close(); }
};
SCENARIOS.eugeneOld = (o = {}) => SCENARIOS.eugene({ ...o, worker: 'worker-1.11.0' });

// Part-way through the update: a laptop still on v1.14.0 has a fast clock, and
// other v1.14.0 laptops have right ones. The fast clock must not leak, through
// the updated laptops, onto records it never touched — or a correct v1.14.0
// laptop's change to them would be stamped older and lost.
SCENARIOS.eugeneMixed = async ({ worker = WORKER, app = APP } = {}) => {
  const tag = `eugeneMixed[${app} + 11e6e37 on ${worker}]`;
  console.log(`\n# ${tag}`);
  const server = await startServer({ workerPath: workerPath(worker) });
  const f = await fleet(server, { desk: app, fast14: { app: '11e6e37', skewMs: 20 * 60000 }, vitals: app, dentist14: '11e6e37', checkout: app });
  const stations = ['desk', 'fast14', 'vitals', 'dentist14', 'checkout'];
  try {
    await f.call('desk', 'makeClinic', { name: 'Rollout Clinic' });
    await f.syncAll(2);
    for (const n of stations) await f.call(n, 'adoptClinic');
    await f.call('fast14', 'checkin', { first: 'M00' });      // the fast laptop is busy with someone else
    await f.syncAll(2);
    await f.call('desk', 'checkin', { first: 'M01' });
    await f.syncAll(2);
    await f.call('vitals', 'vitalsRoute', { first: 'M01', route: 'dentist' });
    await f.syncAll(2);
    await f.call('dentist14', 'finishVisit', { first: 'M01' });
    await f.syncAll(3);
    record(tag, 'a visit a v1.14.0 dentist finished reaches check-out, though a v1.14.0 laptop elsewhere runs 20 min fast', (await f.call('checkout', 'queues')).checkout.includes('M01'));
    const st = await Promise.all(stations.map(async (n) => (await f.call(n, 'status', { first: 'M01' })).status));
    record(tag, '...and every laptop reads it completed', st.every((x) => x === 'completed'), { detail: st.join(',') });
  } finally { await f.close(); await server.close(); }
};

const ORDER = ['baseline', 'compat', 'xraylaptop', 'catchup', 'catchup5', 'poison', 'orphans', 'orphansOld', 'echo', 'freeplan', 'swap', 'eugene', 'eugeneOld', 'eugeneMixed'];
SCENARIOS.catchup5 = (o = {}) => SCENARIOS.catchup({ ...o, down: 5, up: 2, targetCycles: 3 });
// With parents first, the v1.14 worker hands this catch-up out with no orphans
// at all; the old one, which clinics run until they paste the new one, still
// does — so the failed-page case is exercised there too.
SCENARIOS.orphansOld = (o = {}) => SCENARIOS.orphans({ ...o, worker: 'worker-1.11.0' });
const chosen = WANT.length ? WANT : (QUICK ? ['baseline', 'compat', 'xraylaptop', 'catchup', 'poison', 'orphans', 'orphansOld', 'echo', 'swap', 'eugene', 'eugeneOld', 'eugeneMixed'] : ORDER);
const started = Date.now();
for (const s of chosen) {
  if (!SCENARIOS[s]) { console.error('unknown scenario ' + s); process.exit(2); }
  try { await SCENARIOS[s](); } catch (e) { record(s, 'scenario ran to completion', false, { detail: e.message }); }
}
const hardFails = results.filter((r) => !r.ok && r.hard);
const softFails = results.filter((r) => !r.ok && !r.hard);
console.log(`\n=== ${results.length} checks: ${results.filter((r) => r.ok).length} passed, ${hardFails.length} HARD failures, ${softFails.length} soft (latency) misses — ${((Date.now() - started) / 1000).toFixed(0)}s ===`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ results, quick: QUICK, at: new Date().toISOString() }, null, 1));
process.exit(hardFails.length || (STRICT && softFails.length) ? 1 : 0);
