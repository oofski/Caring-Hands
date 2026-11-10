// One simulated clinic laptop for the sync rig: a child process running a REAL
// copy of the app's data layer (db.js) and sync engine (cloud.js) on its own
// SQLite file, driven by the orchestrator over IPC.
//
// Which version of the app it runs is chosen by RIG_SRC — a directory holding
// db.js and cloud.js. By default that is this checkout's src/main; run.mjs
// extracts older versions from git so a mixed fleet can be tested.
//
// argv: name, dataDir, serverUrl, key

'use strict';
const path = require('path');
const crypto = require('crypto');

const [name, dataDir, url, key] = process.argv.slice(2);
// The app's built-in default cloud is the clinic's REAL server. A rig laptop
// must never be able to reach it: refuse anything that is not this machine.
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(String(url || ''))) {
  console.error(`[${name}] refusing to start: rig laptops only talk to 127.0.0.1 (got ${url})`);
  process.exit(2);
}

// A laptop whose clock is wrong (RIG_CLOCK_SKEW_MS, + ahead / - behind): every
// clock reading in this process, the app's included, is off by that much.
// Volunteer laptops at a fairground are: a wrong time zone with the time set by
// hand, no time sync for weeks.
const SKEW = Number(process.env.RIG_CLOCK_SKEW_MS || 0);
if (SKEW) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  class SkewedDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(realNow() + SKEW); }
    static now() { return realNow() + SKEW; }
  }
  global.Date = SkewedDate;
}

const SRC = process.env.RIG_SRC || path.resolve(__dirname, '../../src/main');
const db = require(path.join(SRC, 'db.js'));

// Tag every request with this laptop's name so the server can log and
// throttle per laptop. Also count what this laptop actually downloaded.
let downloaded = 0, uploaded = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const headers = Object.assign({}, init.headers || {}, { 'x-rig-laptop': name });
  if (init.body) uploaded += Buffer.byteLength(String(init.body));
  const res = await realFetch(input, Object.assign({}, init, { headers }));
  const len = Number(res.headers.get('content-length') || 0);
  downloaded += len;
  return res;
};

db.init(dataDir);
// Point at the rig BEFORE the sync engine is ever loaded or run.
db.setSyncMeta({ url, key, mode: 'online', cursor: '' });
const cloud = require(path.join(SRC, 'cloud.js'));
const admin = db.login('admin', 'admin');

const SIGNED = [{ type: 'general', signer_name: 'Rig Patient', signature_png: 'data:image/png;base64,' + Buffer.alloc(400, 7).toString('base64') }];
const byFirst = (first) => {
  const all = db.listPatients({ eventId: 'all' }).filter((p) => p.first_name === first);
  return all.length ? all[all.length - 1] : null;
};
const image = (bytes) => 'data:image/jpeg;base64,' + crypto.randomBytes(bytes).toString('base64');

const commands = {
  async idle() { return { ok: true }; },

  async sync() {
    const t0 = Date.now();
    const r = await cloud.syncOnce();
    const m = db.getSyncMeta();
    return { r, ms: Date.now() - t0, cursor: m.cursor, lastError: m.lastError, downloaded, uploaded, settings: lanes() };
  },

  async makeClinic({ name: evName }) {
    const ev = db.createEvent(admin, { name: evName || 'Rig Clinic' });
    db.setActiveEvent(admin, ev.id);
    return { id: ev.id };
  },

  async adoptClinic() {
    // Laptops that joined later take the clinic the others are running.
    const ev = db.getActiveEvent && db.getActiveEvent();
    if (ev) return { id: ev.id, name: ev.name };
    const list = db.listEvents();
    if (list.length) { db.setActiveEvent(admin, list[list.length - 1].id); return { id: list[list.length - 1].id }; }
    return { id: null };
  },

  // Patients checked in and through vitals, routed to the dentist.
  async createPatients({ prefix = 'P', n = 1, start = 0 }) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const first = `${prefix}${String(start + i).padStart(2, '0')}`;
      const p = db.createPatient(admin, {
        first_name: first, last_name: 'Rig', dob: '1980-01-01', demographics: { city: 'Sandy' }, medical_history: {},
        dental_history: { reason: 'Pain', visit_type: 'filling' }, route: 'dentist', consents: SIGNED,
      });
      db.saveVitals(admin, p.id, { bp_systolic: 120 + (i % 20), bp_diastolic: 78, heart_rate: 70 });
      db.routePatient(admin, p.id, 'dentist');
      out.push(first);
    }
    return { created: out.length };
  },

  // --- One patient at a time, station by station (the Eugene scenario) ---
  // Checked in at the desk, consents signed, no vitals yet.
  async checkin({ first, visit = 'filling' }) {
    const p = db.createPatient(admin, {
      first_name: first, last_name: 'Rig', dob: '1980-01-01', demographics: { city: 'Eugene' }, medical_history: {},
      dental_history: { reason: 'Pain', visit_type: visit }, consents: SIGNED,
    });
    return { id: p.id };
  },
  // The front desk's "They're here — ready to go".
  async arrive({ first, route = 'dentist' }) {
    db.confirmArrival(admin, byFirst(first).id, { route });
    return { ok: true };
  },
  // The vitals station: vitals, then "Sign off & send to …".
  async vitalsRoute({ first, route = 'dentist', bp = 128 }) {
    const p = byFirst(first);
    db.saveVitals(admin, p.id, { bp_systolic: bp, bp_diastolic: 80, heart_rate: 72 });
    db.routePatient(admin, p.id, route);
    return { ok: true };
  },
  async route({ first, route }) { db.routePatient(admin, byFirst(first).id, route); return { ok: true }; },
  async note({ first, text }) { db.addStationNote(admin, byFirst(first).id, text); return { ok: true }; },
  // The hygienist's "Save cleaning" (progress, not complete).
  async cleaning({ first }) {
    db.saveTreatment(admin, byFirst(first).id, { cleaning: { prophy: true }, provider_name: 'Hyg Rig' }, false);
    return { ok: true };
  },
  // The Dentist screen's "Mark visit complete": it saves the chart as this
  // laptop holds it (a hygienist's cleaning included), plus a filling.
  async finishVisit({ first }) {
    const p = byFirst(first);
    const t = db.getPatient(p.id).treatment || {};
    db.saveTreatment(admin, p.id, {
      fillings: [...(t.fillings || []), { tooth: '3', surfaces: ['O'] }], extractions: t.extractions || [], cleaning: t.cleaning || {},
      anesthetic: t.anesthetic || [], other_procedures: t.other_procedures || null, clinical_notes: t.clinical_notes || null,
      provider_name: 'Dr Rig', provider_signature: t.provider_signature || null,
    }, 'complete');
    return { ok: true };
  },
  // Who each station's screen lists, by the screens' own rules
  // (provider.js, hygienist.js, checkout.js).
  async queues() {
    const pts = db.listPatients({ eventId: 'all' }).map((p) => db.getPatient(p.id));
    const route = (p) => (p.triage ? p.triage.route : null);
    const ready = pts.filter((p) => ['triaged', 'in_treatment'].includes(p.status));
    return {
      dentist: ready.filter((p) => ['dentist', 'both', null, undefined].includes(route(p))).map((p) => p.first_name).sort(),
      hygienist: ready.filter((p) => ['hygienist', 'both'].includes(route(p))).map((p) => p.first_name).sort(),
      checkout: pts.filter((p) => p.status === 'completed').map((p) => p.first_name).sort(),
    };
  },
  // A patient's record as this laptop holds it, for convergence checks.
  async record({ first }) {
    const p = byFirst(first);
    if (!p) return null;
    const f = db.getPatient(p.id);
    const t = f.triage || {};
    return { status: f.status, arrived: !!f.arrived_at, route: t.route || null, bp: t.bp_systolic == null ? null : t.bp_systolic,
      signedOff: !!t.emt_signed_off, notes: (t.station_notes || []).map((n) => n.note).sort(),
      cleaning: !!(f.treatment && f.treatment.cleaning && Object.keys(f.treatment.cleaning).length),
      fillings: f.treatment ? (f.treatment.fillings || []).length : 0 };
  },

  async addXrays({ first, count = 1, bytes = 300 * 1024 }) {
    const names = Array.isArray(first) ? first : [first];
    let added = 0;
    for (let i = 0; i < count; i++) {
      const p = byFirst(names[i % names.length]);
      if (!p) throw new Error('no patient ' + names[i % names.length]);
      db.addXray(admin, p.id, { image_png: image(bytes), tooth: String((i % 32) + 1), note: 'rig' });
      added++;
    }
    return { added };
  },

  // An image saved by an OLDER app version: bigger than the cloud can store.
  // Arrives through the same path a restore or an old laptop's edit would.
  async addLegacyXray({ first, bytes = 1600 * 1024 }) {
    const p = byFirst(first);
    const bundle = db.exportClinicBundle(p.event_id);
    const pu = bundle.patients.find((x) => x.id === p.id).uid;
    db.applyRemoteRows([{ entity: 'xray', uid: crypto.randomUUID(), patient_uid: pu, deleted: 0,
      updated_at: '2026-01-01T00:00:00.000Z@legacy', event_uid: null,
      data: { station: null, image_png: image(bytes), note: 'legacy', tooth: '7', created_at: '2026-01-01T00:00:00.000Z' } }]);
    const x = db.listXrays(p.id).find((r) => r.note === 'legacy');
    db.updateXrayTooth(admin, x.id, '8'); // dirty, as an old laptop's edit would leave it
    return { id: x.id };
  },

  // Re-label the tooth on a patient's first x-ray: an edit of an image another
  // laptop took.
  async retooth({ first, tooth }) {
    const p = byFirst(first);
    const x = db.listXrays(p.id)[0];
    db.updateXrayTooth(admin, x.id, String(tooth));
    return { id: x.id };
  },
  async teeth({ first }) {
    const p = byFirst(first);
    return { teeth: p ? db.listXrays(p.id).map((x) => x.tooth) : [] };
  },

  async complete({ first }) {
    const p = byFirst(first);
    db.saveTreatment(admin, p.id, { fillings: [{ tooth: '3', surfaces: ['O'] }], provider_name: 'Dr Rig' }, 'complete');
    return { ok: true };
  },

  async dismiss({ first }) {
    const p = byFirst(first);
    db.dismissPatient(admin, p.id);
    return { ok: true };
  },

  async status({ first }) {
    const p = byFirst(first);
    return { status: p ? p.status : null };
  },

  // Everything a laptop knows about a patient that matters for safety checks.
  async chart({ first }) {
    const p = byFirst(first);
    if (!p) return null;
    const full = db.getPatient(p.id);
    return {
      status: full.status,
      bp: full.triage ? full.triage.bp_systolic : null,
      xrays: db.listXrays(p.id).length,
      consents: (full.consents || []).length,
    };
  },

  // What this laptop holds, for convergence checks. Every child kind is
  // counted: a lost orphan shows up here as a shortfall in one of them.
  async counts() {
    const pts = db.listPatients({ eventId: 'all' });
    let xr = 0, triaged = 0, consents = 0, treatments = 0;
    for (const p of pts) {
      xr += db.listXrays(p.id).length;
      const full = db.getPatient(p.id);
      if (full.triage && full.triage.bp_systolic != null) triaged++;
      consents += (full.consents || []).length;
      if (full.treatment) treatments++;
    }
    return { patients: pts.length, xrays: xr, withVitals: triaged, consents, treatments, pending: (db.getSyncPending ? db.getSyncPending() : []).length };
  },

  async resetCursor() {
    if (db.resetSyncCursor) db.resetSyncCursor();
    else db.setSyncMeta({ cursor: '' });
    return { ok: true };
  },

  async meters() { return { downloaded, uploaded }; },

  // Rows still waiting to be sent. (Collecting only stamps a row whose content
  // changed, exactly as the next real collect would, so this is a safe peek.)
  async dirty() { return { rows: db.collectSyncRows(100000).rows.length }; },
};

// Any setting whose name mentions a cursor, so lane cursors show up whatever
// they end up being called.
function lanes() {
  try {
    const m = db.getSyncMeta();
    const out = { cursor: m.cursor };
    for (const k of ['cloud_lanes', 'cloud_server_instance']) {
      const v = db.getSetting ? db.getSetting(k) : undefined;
      if (v != null && v !== '') out[k] = v;
    }
    return out;
  } catch (_e) { return {}; }
}

process.on('message', async (m) => {
  try {
    const fn = commands[m.cmd];
    if (!fn) throw new Error('unknown command ' + m.cmd);
    const res = await fn(m.args || {});
    process.send({ id: m.id, res });
  } catch (e) {
    process.send({ id: m.id, err: e && e.message ? e.message : String(e) });
  }
});
process.send({ ready: true });
