'use strict';

/**
 * Caring Hands — local-first data layer.
 *
 * A single embedded SQLite database holds every clinic record. No network
 * calls are ever made from this module; all data lives on the device and is
 * only ever copied out by an explicit export/backup action.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

let db = null;

/* ------------------------------------------------------------------ */
/*  Connection & schema                                                */
/* ------------------------------------------------------------------ */

function init(userDataDir) {
  const dir = userDataDir;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'caring-hands.db');

  db = new Database(dbPath);
  // The stamp clock belongs to the database: read afresh from the one opened.
  _lastStamp = null;
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  migrate();
  seed();
  // The standing list of volunteers, and the two shared desk logins every
  // clinic needs. Both are idempotent, so an upgrade picks them up on first run.
  backfillStaffDirectory();
  ensureClinicAccounts(null);
  return dbPath;
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      username     TEXT UNIQUE NOT NULL,
      full_name    TEXT NOT NULL,
      role         TEXT NOT NULL CHECK (role IN ('admin','doctor','triage','emt','checkout','hygienist')),
      salt         TEXT NOT NULL,
      hash         TEXT NOT NULL,
      active       INTEGER NOT NULL DEFAULT 1,
      created_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT NOT NULL,
      location     TEXT,
      start_date   TEXT,
      end_date     TEXT,
      languages    TEXT NOT NULL DEFAULT 'en,es',
      active       INTEGER NOT NULL DEFAULT 1,
      -- v1.9.0: whether this clinic's PUBLIC pre-registration link accepts
      -- sign-ups. Deliberately separate from "active": active names the one
      -- clinic that is running right now (where a walk-in is filed), while any
      -- number of clinics may be taking sign-ups ahead of time. Open by default
      -- so a clinic that has never touched the setting behaves as it always has.
      prereg_open  INTEGER NOT NULL DEFAULT 1,
      created_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS patients (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id        INTEGER NOT NULL REFERENCES events(id),
      language        TEXT NOT NULL DEFAULT 'en',
      first_name      TEXT NOT NULL,
      last_name       TEXT NOT NULL,
      dob             TEXT,
      gender          TEXT,
      phone           TEXT,
      email           TEXT,
      demographics    TEXT NOT NULL DEFAULT '{}',   -- JSON: address, contacts, etc.
      medical_history TEXT NOT NULL DEFAULT '{}',   -- JSON
      dental_history  TEXT NOT NULL DEFAULT '{}',   -- JSON
      status          TEXT NOT NULL DEFAULT 'checked_in',
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS consents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id    INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      type          TEXT NOT NULL,                  -- 'general' | 'oral_surgery'
      version       TEXT NOT NULL,                  -- consent text version + language
      language      TEXT NOT NULL,
      signer_name   TEXT NOT NULL,
      relationship  TEXT,
      signature_png TEXT NOT NULL,                  -- data URL
      signed_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS triage (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id       INTEGER NOT NULL UNIQUE REFERENCES patients(id) ON DELETE CASCADE,
      complaint        TEXT,
      flags            TEXT NOT NULL DEFAULT '[]',  -- JSON array of flag keys
      checklist        TEXT NOT NULL DEFAULT '{}',  -- JSON: cleaning/extraction/filling/none/referral
      teeth            TEXT NOT NULL DEFAULT '[]',  -- JSON array of tooth ids
      notes            TEXT,
      xray_count       INTEGER NOT NULL DEFAULT 0,
      xray_station     TEXT,
      assigned_to      TEXT,                        -- provider/station name
      status           TEXT NOT NULL DEFAULT 'waiting',
      triaged_by       INTEGER REFERENCES users(id),
      triaged_at       TEXT
    );

    CREATE TABLE IF NOT EXISTS treatments (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id         INTEGER NOT NULL UNIQUE REFERENCES patients(id) ON DELETE CASCADE,
      fillings           TEXT NOT NULL DEFAULT '[]',  -- JSON
      extractions        TEXT NOT NULL DEFAULT '[]',  -- JSON
      cleaning           TEXT NOT NULL DEFAULT '{}',  -- JSON
      anesthetic         TEXT NOT NULL DEFAULT '[]',  -- JSON
      other_procedures   TEXT,
      clinical_notes     TEXT,
      provider_name      TEXT,
      provider_signature TEXT,                        -- data URL
      locked             INTEGER NOT NULL DEFAULT 0,
      -- v1.10.0: notes added AFTER the visit was completed. Append-only, each
      -- one stamped with who wrote it and when. A signed clinical note is a
      -- record of what was done at the time; correcting it by overwriting
      -- destroys that, so later thoughts are added beside it instead.
      addenda            TEXT NOT NULL DEFAULT '[]',  -- JSON
      completed_by       INTEGER REFERENCES users(id),
      completed_at       TEXT
    );

    CREATE TABLE IF NOT EXISTS xrays (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id  INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      station     TEXT,
      image_png   TEXT NOT NULL,                      -- data URL
      note        TEXT,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER REFERENCES users(id),
      user_name   TEXT,
      action      TEXT NOT NULL,
      entity      TEXT,
      entity_id   INTEGER,
      detail      TEXT,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_patients_event ON patients(event_id);
    CREATE INDEX IF NOT EXISTS idx_patients_name  ON patients(last_name, first_name);
    CREATE INDEX IF NOT EXISTS idx_consents_pt    ON consents(patient_id);
    CREATE INDEX IF NOT EXISTS idx_xrays_pt       ON xrays(patient_id);
  `);

  // Widen the users.role CHECK to include the new roles (must run before seed).
  recreateUsersRoleCheck();

  // Additive column migrations (safe to run on existing databases).
  addColumn('triage', 'triage_signature', 'TEXT');
  addColumn('triage', 'triage_signer_name', 'TEXT');
  addColumn('triage', 'teeth_notes', "TEXT NOT NULL DEFAULT '{}'");
  // v1.0.6: staff-measured vitals (with accountability) on the triage row.
  addColumn('triage', 'bp_systolic', 'INTEGER');
  addColumn('triage', 'bp_diastolic', 'INTEGER');
  addColumn('triage', 'heart_rate', 'INTEGER');
  addColumn('triage', 'vitals_by', 'INTEGER');
  addColumn('triage', 'vitals_at', 'TEXT');
  // v1.0.6: oral-surgery consent tooth numbers the doctor fills in later.
  addColumn('consents', 'tooth_numbers', 'TEXT');
  addColumn('consents', 'amended_by', 'TEXT');
  addColumn('consents', 'amended_at', 'TEXT');
  // v1.0.6: checkout dismissal.
  addColumn('patients', 'dismissed_by', 'INTEGER');
  addColumn('patients', 'dismissed_at', 'TEXT');
  addColumn('xrays', 'updated_at', 'TEXT');
  // v1.5.0: an x-ray can be assigned to a specific tooth (e.g. imported from DEXIS).
  addColumn('xrays', 'tooth', 'TEXT');
  // v1.0.7: event-scoped staff. NULL = global (e.g. administrators) so they
  // survive every event. Existing rows default to NULL and stay global.
  addColumn('users', 'event_id', 'INTEGER');
  // v1.0.8: EMT confirms blood-thinner use with the patient after vitals.
  addColumn('triage', 'blood_thinner', 'TEXT');          // 'yes' | 'no' | null (unasked)
  addColumn('triage', 'blood_thinner_detail', 'TEXT');   // which thinner(s), when known
  // v1.0.9: the EMT station routes each patient after vitals — to the dentist
  // (fillings/extractions + treatment planning), the hygienist (cleaning), or
  // both. Replaces the separate triage station.
  addColumn('triage', 'route', 'TEXT');                  // 'dentist' | 'hygienist' | 'both' | null
  addColumn('triage', 'routed_by', 'INTEGER');
  addColumn('triage', 'routed_at', 'TEXT');
  // v1.2.0: the EMT's yes/no medical confirmations (JSON), and whether the EMT
  // has signed the patient off from the vitals station into a clinical queue.
  addColumn('triage', 'emt_review', "TEXT NOT NULL DEFAULT '{}'");
  addColumn('triage', 'emt_signed_off', 'INTEGER NOT NULL DEFAULT 0');
  // v1.4.7: when a reading is high, the EMT may record up to 2 additional BP
  // readings (re-checks). Stored as a small JSON array on the triage row.
  addColumn('triage', 'bp_rechecks', "TEXT NOT NULL DEFAULT '[]'");
  // v1.12.0: short handover notes written by the front desk and the vitals
  // station for the clinician who sees the patient next. Append-only JSON array
  // of { note, station, by, by_name, at }.
  //
  // NULL, not '[]', on every existing row. That matters for sync: see
  // rebaselineTriageSig below.
  addColumn('triage', 'station_notes', 'TEXT');

  // v1.1.0: cloud sync. Each syncable row carries a stable uid (cloud identity),
  // an updated_at revision, and synced_rev (the revision last pushed/applied —
  // a row is "dirty" when updated_at != synced_rev). Denormalized *_by_name
  // columns let accountability survive across devices without syncing accounts.
  // v1.4.4: staff accounts sync too, so a team created on one laptop appears on
  // every laptop. The users table gets the same sync bookkeeping columns.
  for (const tbl of ['events', 'patients', 'triage', 'treatments', 'consents', 'xrays', 'users']) {
    addColumn(tbl, 'uid', 'TEXT');
    addColumn(tbl, 'updated_at', 'TEXT');
    addColumn(tbl, 'synced_rev', 'TEXT');   // sig last confirmed synced (== sig means clean)
    addColumn(tbl, 'content_rev', 'TEXT');  // sig that updated_at currently corresponds to
  }
  // v1.4.6: which event the clinic is CURRENTLY on is synced across laptops via a
  // globally-ordered "selected_at" stamp (the event with the greatest one, that is
  // still turned on, is the active event everywhere). Before this, "Set active" was
  // a local-only setting, so laptops could sit on different events and split the queue.
  addColumn('events', 'selected_at', 'TEXT');
  // v1.9.0: the public pre-registration link is now its own switch, so several
  // clinics can collect sign-ups at once while exactly one clinic is live.
  // Existing clinics migrate to OPEN, which is what they were before it existed.
  addColumn('events', 'prereg_open', 'INTEGER NOT NULL DEFAULT 1');
  // v1.10.0: addenda to a completed visit — see the treatments schema above.
  addColumn('treatments', 'addenda', "TEXT NOT NULL DEFAULT '[]'");
  addColumn('patients', 'dismissed_by_name', 'TEXT');
  // v1.5.24: the front desk confirms the patient is physically here and ready to
  // be seen (consents checked, station assigned). Pre-registered patients can sit
  // in the queue for days before they walk in, so "checked in" alone can't mean
  // "present".
  addColumn('patients', 'arrived_at', 'TEXT');
  addColumn('patients', 'arrived_by_name', 'TEXT');
  // v1.6.0: deleting a record locally used to be undone by the next sync — the
  // row was simply pulled back from the cloud. A tombstone is the record OF a
  // deletion: it carries the uid and nothing else (no patient data), is pushed
  // like any other row, and tells every other station and the cloud to drop it.
  // Rows a restore is deliberately bringing back from the dead. Consumed once,
  // when the row is next pushed, so the cloud lets it past a sticky deletion.
  db.exec('CREATE TABLE IF NOT EXISTS undeletes (uid TEXT PRIMARY KEY, created_at TEXT NOT NULL)');
  // v1.15.0: the stamp of the deletion a restore undoes, so its re-send is
  // stamped past it (the cloud takes a revival only when it is newer).
  addColumn('undeletes', 'at', 'TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS tombstones (
    uid TEXT PRIMARY KEY, entity TEXT NOT NULL, event_uid TEXT,
    updated_at TEXT NOT NULL, synced_rev TEXT, created_at TEXT NOT NULL)`);
  // v1.6.0: what a finished clinic leaves behind — counts only, no patients.
  db.exec(`CREATE TABLE IF NOT EXISTS event_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, event_id INTEGER,
    summary TEXT NOT NULL, patients_seen INTEGER, finished_at TEXT,
    finished_by_name TEXT, created_at TEXT, updated_at TEXT,
    synced_rev TEXT, content_rev TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_reports_event ON event_reports(event_id)');
  // One report per event. Without this two stations finishing offline each
  // create a row, the roll-up double-counts, and refreshing only updates one.
  try {
    db.exec(`DELETE FROM event_reports WHERE id NOT IN
             (SELECT MAX(id) FROM event_reports GROUP BY event_id)`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_event_unique ON event_reports(event_id)');
  } catch (_e) { /* index already present */ }
  // v1.6.7: the people who have ever worked a Caring Hands clinic. A staff
  // ACCOUNT is scoped to one clinic and is deliberately destroyed when the
  // clinic ends ("Start fresh"); this is the standing list of the volunteers
  // themselves, so the next clinic is a pick from a list rather than re-typing
  // everyone. It holds no patient data — a name, a username, the role they last
  // worked, and their password so their login keeps working year to year.
  db.exec(`CREATE TABLE IF NOT EXISTS staff_directory (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT,
    username TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL, role TEXT NOT NULL,
    salt TEXT, hash TEXT,
    last_event_name TEXT, last_used_at TEXT, times_served INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT, synced_rev TEXT, content_rev TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_staffdir_name ON staff_directory(full_name)');
  addColumn('triage', 'triaged_by_name', 'TEXT');
  addColumn('triage', 'vitals_by_name', 'TEXT');
  addColumn('triage', 'routed_by_name', 'TEXT');
  addColumn('treatments', 'completed_by_name', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sync_patients ON patients(uid)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sync_events ON events(uid)');
  // v1.14.0: every pulled row is looked up by uid, and only patients and events
  // had an index on it. Measured on a clinic with 200 x-rays: 200 x-ray lookups
  // took 3.0 s without one and 3.4 ms with it.
  for (const t of ['triage', 'treatments', 'consents', 'xrays', 'users', 'staff_directory', 'event_reports']) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_${t}_uid ON ${t}(uid)`);
  }
  migrateXraySigCache();
  // v1.15.0: what each synced record looked like, field by field, at the
  // version this laptop last sent or received (see FIELD_MERGE): a short hash
  // and a stamp per field group, the version's stamp (at) and its content
  // signature (sg). Small.
  db.exec(`CREATE TABLE IF NOT EXISTS sync_fields (
    tbl TEXT NOT NULL, uid TEXT NOT NULL, fh TEXT NOT NULL, fs TEXT NOT NULL,
    PRIMARY KEY (tbl, uid))`);
  addColumn('sync_fields', 'at', 'TEXT');
  addColumn('sync_fields', 'sg', 'TEXT');
  // Records deleted since (a finished clinic) leave nothing behind.
  for (const t of Object.values(ENTITY_TABLE)) {
    db.prepare(`DELETE FROM sync_fields WHERE tbl = ? AND uid NOT IN (SELECT uid FROM ${t} WHERE uid IS NOT NULL)`).run(t);
  }
  // A stamp clock saved while this laptop's clock was far ahead (since put
  // right) would keep every stamp ahead for as long: it is let go. Each change
  // is stamped past the version it replaces (stampAfter), so nothing relies on
  // it to stay in order.
  {
    const saved = Date.parse(String(getSetting('cloud_last_stamp') || '').split('@')[0]);
    if (Number.isFinite(saved) && saved > Date.now() + 60 * 60 * 1000) setSetting('cloud_last_stamp', '');
  }
  // v1.14.0: rows waiting for their parent, one table row each. They used to be
  // ONE settings value, rewritten whole — images included — after every page:
  // 63 s of frozen screen catching up 250 x-rays on the old protocol, and past
  // ~512 MB a list too big to save at all, so the laptop could never get past
  // that page. Now each page writes only the rows that started or stopped
  // waiting.
  db.exec(`CREATE TABLE IF NOT EXISTS sync_pending (
    uid TEXT PRIMARY KEY, updated_at TEXT NOT NULL, entity TEXT, patient_uid TEXT, event_uid TEXT,
    deleted INTEGER NOT NULL DEFAULT 0, env TEXT NOT NULL)`);
  // The old setting is kept as a small mirror (see writePendingMirror), so a
  // laptop put back on an older version still sees what was waiting. Whatever
  // is in it now — v1.13's list, if a laptop was downgraded and upgraded again
  // — is MERGED in: replacing the table with it deleted every row this version
  // had waiting and the older one never saw.
  lastMirror = null; // a different database file may have been opened
  const oldPending = safeJson(getSetting('cloud_pending'), []);
  if (Array.isArray(oldPending) && oldPending.length) db.transaction(() => mergePending(oldPending))();
  // v1.5.21 ONE-TIME HEAL. Until now the pull cursor was a timestamp high-water
  // mark, so any row that reached the cloud with an older stamp — a check-in made
  // while this station was offline, or anything written by a laptop whose clock
  // was behind — fell below the mark and was never handed to this station again.
  // Patients really were missing on one laptop and present on another. Clearing
  // the cursor once makes this station re-read the whole clinic and pick up
  // everyone it skipped; applying rows is idempotent, so it is safe to repeat.
  if (getSetting('cloud_cursor_heal') !== 'v1') {
    setSetting('cloud_cursor', '');
    setSetting('cloud_pending', '[]');
    db.exec('DELETE FROM sync_pending');
    lastMirror = '[]';
    setSetting('cloud_cursor_heal', 'v1');
  }
  rebaselineTriageSig();
}

// v1.14.0: the x-ray signature cache.
//
// Deciding whether an x-ray needs uploading meant hashing its whole image, for
// every x-ray in the clinic, every four seconds: 741 ms of the main process per
// cycle on a clinic with 200 films, and growing with every one taken. The hash
// of an unchanged image never changes, so it is kept beside the image, and a
// trigger throws the kept hash away the moment any column it covers is written.
//
// A side table rather than a column, so caching a hash never rewrites a
// megabyte-sized row. The trigger's name carries a hash of the column list: if
// a later version adds a synced x-ray column, the old trigger (which would miss
// writes to it) is replaced rather than kept by IF NOT EXISTS.
function migrateXraySigCache() {
  db.exec('CREATE TABLE IF NOT EXISTS xray_sig (id INTEGER PRIMARY KEY, sig TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_xrays_synced ON xrays(synced_rev)');
  const cols = SYNC_COLS.xray;
  const name = 'trg_xray_sig_upd_' + crypto.createHash('sha256').update(cols.join(',')).digest('hex').slice(0, 8);
  const trigger = (n) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(n);
  const stale = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_xray_sig_upd_%' AND name <> ?").all(name);
  // A kept hash is only trustworthy if both triggers have existed for as long
  // as it has. If either is missing now — first run, a changed column list, or
  // something rebuilt the xrays table (which drops its triggers) — any writes
  // made meanwhile went unseen, so every kept hash is thrown away.
  if (stale.length || !trigger(name) || !trigger('trg_xray_sig_del')) db.exec('DELETE FROM xray_sig');
  for (const t of stale) db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER UPDATE OF ${cols.join(', ')} ON xrays
           BEGIN DELETE FROM xray_sig WHERE id = NEW.id; END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_xray_sig_del AFTER DELETE ON xrays
           BEGIN DELETE FROM xray_sig WHERE id = OLD.id; END`);
  // X-rays to send again although they are marked sent (a new database). A
  // side table, because clearing synced_rev on the image row rewrote every
  // image in the clinic in one go: seconds of frozen screen and 200 MB written.
  db.exec('CREATE TABLE IF NOT EXISTS xray_unsent (id INTEGER PRIMARY KEY)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_xray_unsent_del AFTER DELETE ON xrays
           BEGIN DELETE FROM xray_unsent WHERE id = OLD.id; END`);
}
// The cache holds sig(buildData('xray', row)). That is a function of the row's
// own columns only while none of them is a name resolved from the users table.
const xraySigCacheOn = () => !SYNC_COLS.xray.some((c) => NAME_SOURCE[c]) && getSetting('cloud_xray_sigcache') !== 'off';

// ONE-TIME, on the upgrade that adds station_notes to SYNC_COLS.triage.
//
// A row is "dirty" when its content hash differs from synced_rev, so adding a
// column to the hashed payload makes EVERY triage row on EVERY laptop dirty at
// once. The wasted push is not the problem. The problem is the STAMP:
// collectSyncRows re-stamps a dirty row's updated_at to NOW unless content_rev
// already matches the new hash — and last-write-wins is decided on that stamp.
// An upgraded laptop would hand its UNCHANGED triage rows a brand-new timestamp
// and beat a peer's genuinely newer edit that had not synced yet. Data lost by
// adding a column nobody has written to.
//
// Setting content_rev (and NOT synced_rev) is the whole fix, and it is safe by
// construction: the row still pushes once, carrying identical content with its
// ORIGINAL timestamp, so last-write-wins is untouched. The worst case if this
// is somehow wrong for a row is one redundant push — never a lost edit.
function rebaselineTriageSig() {
  if (getSetting('triage_sig_rebaseline') === 'station_notes') return;
  try {
    const rows = db.prepare('SELECT * FROM triage').all();
    const upd = db.prepare('UPDATE triage SET content_rev = ? WHERE id = ?');
    const tx = db.transaction(() => {
      for (const row of rows) {
        if (!row.updated_at) continue; // never stamped: nothing to preserve
        upd.run(sig(buildData('triage', row)), row.id);
      }
    });
    tx();
  } catch (_e) { /* a failed re-baseline costs a re-stamp, never a lost row */ }
  setSetting('triage_sig_rebaseline', 'station_notes');
}

/* ------------------------------------------------------------------ */
/*  Sync bookkeeping, for inspection                                   */
/* ------------------------------------------------------------------ */
// Sync is the hardest thing in this app to reason about and has caused more
// production bugs than everything else together, almost always because two
// stations disagreed about what a row's content was. These read and write ONLY
// the three bookkeeping columns — never a row's actual content — so a test (or
// someone debugging a clinic) can see where a row sits and can construct the
// state a previous version would have left behind.
function syncRowState(entity, id) {
  const table = ENTITY_TABLE[entity];
  if (!table) throw new Error('Unknown sync entity: ' + entity);
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!row) return null;
  return {
    uid: row.uid,
    content_now: sig(buildData(entity, row)),
    content_rev: row.content_rev,
    synced_rev: row.synced_rev,
    updated_at: row.updated_at,
  };
}
function setSyncRowState(entity, id, { synced_rev, content_rev, updated_at } = {}) {
  const table = ENTITY_TABLE[entity];
  if (!table) throw new Error('Unknown sync entity: ' + entity);
  const sets = [], args = [];
  if (synced_rev !== undefined) { sets.push('synced_rev = ?'); args.push(synced_rev); }
  if (content_rev !== undefined) { sets.push('content_rev = ?'); args.push(content_rev); }
  if (updated_at !== undefined) { sets.push('updated_at = ?'); args.push(updated_at); }
  if (!sets.length) return;
  db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
}

const ROLES = ['admin', 'doctor', 'triage', 'emt', 'checkout', 'hygienist', 'registration'];
// Roles that do their clinical work on real patients (used for event-scoped
// staff clearing — administrators are global and never swept). 'registration'
// is a front-desk role scoped to the event, so it clears with the rest.
const EVENT_STAFF_ROLES = ['doctor', 'triage', 'emt', 'checkout', 'hygienist', 'registration'];

// SQLite can't ALTER a CHECK constraint, so recreate the users table whenever a
// role in ROLES is missing from the stored CHECK. This is how new roles ship
// (emt/checkout in v1.0.6, hygienist in v1.0.7) WITHOUT ever disabling, dropping
// or resetting existing accounts — every row is copied verbatim, active flag and
// all. Idempotent: no-op once the stored SQL already allows every current role.
function recreateUsersRoleCheck() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (!row) return;
  const missingRole = ROLES.some((r) => !new RegExp(`'${r}'`).test(row.sql));
  if (!missingRole) return;
  // Preserve every column that currently exists (incl. event_id on later
  // upgrades) so no accounts, roles, active flags, or event scoping are lost.
  const existingCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  const rolesSql = ROLES.map((r) => `'${r}'`).join(',');
  // Carry EVERY column that currently exists — including the cloud-sync bookkeeping
  // columns (uid/updated_at/synced_rev/content_rev) so a future role addition never
  // strips a staff account's sync identity (which would re-duplicate them on sync).
  const carried = ['id', 'username', 'full_name', 'role', 'salt', 'hash', 'active', 'created_at', 'event_id', 'uid', 'updated_at', 'synced_rev', 'content_rev']
    .filter((c) => existingCols.includes(c));
  db.pragma('foreign_keys = OFF');
  const tx = db.transaction(() => {
    db.exec(`
      CREATE TABLE users_new (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        username     TEXT UNIQUE NOT NULL,
        full_name    TEXT NOT NULL,
        role         TEXT NOT NULL CHECK (role IN (${rolesSql})),
        salt         TEXT NOT NULL,
        hash         TEXT NOT NULL,
        active       INTEGER NOT NULL DEFAULT 1,
        created_at   TEXT NOT NULL,
        event_id     INTEGER,
        uid          TEXT,
        updated_at   TEXT,
        synced_rev   TEXT,
        content_rev  TEXT
      );
    `);
    db.exec(
      `INSERT INTO users_new (${carried.join(', ')}) SELECT ${carried.join(', ')} FROM users;
       DROP TABLE users;
       ALTER TABLE users_new RENAME TO users;`
    );
  });
  tx();
  db.pragma('foreign_keys = ON');
}

// Add a column only if it does not already exist.
function addColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/* ------------------------------------------------------------------ */
/*  Password hashing (scrypt)                                          */
/* ------------------------------------------------------------------ */

function hashPassword(password, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), useSalt, 64).toString('hex');
  return { salt: useSalt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/*  Seed: default admin + starter event                               */
/* ------------------------------------------------------------------ */

// v1.2.4: the default clinic event shares ONE identity across every device, so a
// patient created on any computer lands in the same event everywhere and shows up
// in every station's queue. Without this each device made its own event with a
// different id, and the active-event queue filtered out patients synced from
// other devices (they synced into the DB but were invisible).
const DEFAULT_EVENT_UID = '00000000-0000-4000-8000-000000000001';
// v1.4.4: the bootstrap administrator (username 'admin') is seeded independently
// on every device. Give it ONE shared cloud identity — exactly like the default
// event — so the seeded admin is a single synced row instead of N colliding
// 'admin' rows (one per laptop). Real, admin-created accounts keep their own
// unique uid and sync normally.
const DEFAULT_ADMIN_UID = '00000000-0000-4000-8000-000000000002';

// Ensure this device's default clinic event uses the shared identity above, and
// that the active event points at it — so cloud-synced patients are visible.
function convergeDefaultEvent() {
  // Already converged on this device — do nothing.
  if (db.prepare('SELECT 1 FROM events WHERE uid = ? LIMIT 1').get(DEFAULT_EVENT_UID)) return;
  // CONSERVATIVE: only ever promote the PRISTINE auto-seed event, identified by
  // its exact seed name + location (never a renamed or user-created event), and
  // never change which event is active. This avoids merging genuinely different
  // clinic events or yanking a clinic off the event they deliberately chose.
  const seedEv = db.prepare("SELECT id FROM events WHERE name = 'Lowell Fairgrounds Clinic' AND location = 'Lowell, OR' ORDER BY id ASC LIMIT 1").get();
  if (!seedEv) return; // no pristine seed to promote — leave every event alone
  db.prepare('UPDATE events SET uid = ?, synced_rev = NULL, content_rev = NULL WHERE id = ?').run(DEFAULT_EVENT_UID, seedEv.id);
  // Re-push its patients so their event_uid updates to the shared identity on
  // every device (the applyRemoteRows UPDATE now carries event_id — see below).
  db.prepare('UPDATE patients SET synced_rev = NULL, content_rev = NULL WHERE event_id = ?').run(seedEv.id);
}

// Point this device's bootstrap admin at the shared identity so every laptop's
// seeded 'admin' is ONE cloud row (not N colliding ones). Conservative: only the
// pristine seed admin (username 'admin', role admin) is promoted, and only when
// nothing already holds the shared uid here.
function convergeSeedAdmin() {
  if (db.prepare('SELECT 1 FROM users WHERE uid = ? LIMIT 1').get(DEFAULT_ADMIN_UID)) return;
  const seed = db.prepare("SELECT * FROM users WHERE username = 'admin' AND role = 'admin' ORDER BY id ASC LIMIT 1").get();
  if (!seed) return;
  if (verifyPassword('admin', seed.salt, seed.hash)) {
    // STILL the untouched default admin/admin. Converge it to the shared uid but
    // stamp it "ancient" so it ALWAYS loses last-write-wins to a laptop that set a
    // real admin password — a fresh install must never reset the clinic's admin.
    // content_rev = sig(data) makes collectSyncRows push it verbatim (no re-stamp).
    const s = sig(buildData('user', seed));
    const ancient = '0000-01-01T00:00:00.000Z@' + (getSetting('cloud_device_id') || '0');
    db.prepare('UPDATE users SET uid = ?, updated_at = ?, synced_rev = NULL, content_rev = ? WHERE id = ?')
      .run(DEFAULT_ADMIN_UID, ancient, s, seed.id);
  } else {
    // The admin password was changed on this laptop: converge to the shared uid and
    // let collectSyncRows stamp it with a real current time so it propagates and
    // wins over any default admin still out there.
    db.prepare('UPDATE users SET uid = ?, synced_rev = NULL, content_rev = NULL WHERE id = ?')
      .run(DEFAULT_ADMIN_UID, seed.id);
  }
}

function seed() {
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (userCount === 0) {
    // Only a bootstrap administrator is created. The admin creates all other
    // staff accounts from Admin > Staff. (No demo doctor/triage accounts.)
    const { salt, hash } = hashPassword('admin');
    db.prepare(
      `INSERT INTO users (username, full_name, role, salt, hash, active, created_at)
       VALUES (?,?,?,?,?,1,?)`
    ).run('admin', 'Clinic Administrator', 'admin', salt, hash, now());
  } else {
    // One-time cleanup for databases seeded by an earlier version: disable the
    // old demo doctor/triage accounts if they still use the default password.
    for (const [u, pw] of [['doctor', 'doctor'], ['triage', 'triage']]) {
      const row = db.prepare("SELECT * FROM users WHERE username = ?").get(u);
      if (row && row.active && verifyPassword(pw, row.salt, row.hash)) {
        db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(row.id);
      }
    }
  }

  const eventCount = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  if (eventCount === 0) {
    // Fresh install: create the default event already carrying the shared
    // identity, so every device's default event is the same cloud entity.
    const info = db.prepare(
      `INSERT INTO events (name, location, start_date, end_date, languages, active, created_at, uid)
       VALUES (?,?,?,?,?,1,?,?)`
    ).run('Lowell Fairgrounds Clinic', 'Lowell, OR', today(), today(), 'en,es', now(), DEFAULT_EVENT_UID);
    setSetting('active_event_id', String(info.lastInsertRowid));
  }
  // Existing installs (or after any event change): make sure the default event is
  // the shared, cross-device identity and the queue is pointed at it.
  convergeDefaultEvent();
  convergeSeedAdmin();
  // Align this laptop's active event with the clinic-wide selection (synced).
  resolveActiveEvent();

  // v1.0.7: adopt any legacy clinical staff (created before event scoping, so
  // event_id IS NULL) into the active event, so "Start fresh for next event"
  // can clear them like any other event staff. Administrators stay global.
  //
  // v1.7.3: ...and so do the shared desk logins. This ran on EVERY launch and
  // swept 'registration' and 'checkout' — which ensureClinicAccounts creates
  // globally on purpose — into the active event. "Start fresh for next event"
  // then deleted them AND tombstoned them, so the front desk and check-out
  // stations lost their logins on every laptop, mid-season.
  const activeId = Number(getSetting('active_event_id'));
  if (activeId) {
    const shared = CLINIC_ACCOUNTS.map(() => '?').join(',');
    db.prepare(`UPDATE users SET event_id = ? WHERE event_id IS NULL AND role != 'admin'
                AND username NOT IN (${shared})`).run(activeId, ...CLINIC_ACCOUNTS.map((c) => c.username));
    // Put back any that an earlier build already re-scoped.
    db.prepare(`UPDATE users SET event_id = NULL WHERE username IN (${shared})`)
      .run(...CLINIC_ACCOUNTS.map((c) => c.username));
  }
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const now = () => new Date().toISOString();
// Never let a malformed JSON column (e.g. from a bad cloud-sync row) throw and
// take down a whole patient list / detail. Falls back to the given default.
function safeJson(str, fallback) {
  if (str == null || str === '') return fallback;
  try { const v = JSON.parse(str); return v == null ? fallback : v; } catch { return fallback; }
}
const today = () => new Date().toISOString().slice(0, 10);

function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?,?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function audit(user, action, entity, entityId, detail) {
  db.prepare(
    `INSERT INTO audit_log (user_id, user_name, action, entity, entity_id, detail, created_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run(
    user ? user.id : null,
    user ? user.full_name : 'system',
    action,
    entity || null,
    entityId || null,
    detail || null,
    now()
  );
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    role: row.role,
    active: !!row.active,
    created_at: row.created_at,
    event_id: row.event_id != null ? row.event_id : null,
  };
}

/* ------------------------------------------------------------------ */
/*  Auth & users                                                       */
/* ------------------------------------------------------------------ */

function login(username, password) {
  const row = db
    .prepare('SELECT * FROM users WHERE username = ? AND active = 1')
    .get(String(username || '').trim().toLowerCase());
  if (!row) return null;
  if (!verifyPassword(password, row.salt, row.hash)) return null;
  audit(publicUser(row), 'login', 'user', row.id, null);
  return publicUser(row);
}

function listUsers() {
  return db.prepare('SELECT * FROM users ORDER BY role, full_name').all().map(publicUser);
}

function createUser(actor, { username, full_name, role, password, event_id }) {
  const u = String(username || '').trim().toLowerCase();
  if (!u || !full_name || !role || !password) throw new Error('Missing required fields.');
  if (!ROLES.includes(role)) throw new Error('Invalid role.');
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(u);
  if (exists) throw new Error('That username already exists.');
  // Administrators are always global (event_id NULL). Clinical staff are scoped
  // to an event so they can be cleared out when the clinic moves on (v1.0.7).
  // A scoped role with no event given falls back to the active event.
  let eid = null;
  if (role !== 'admin') {
    eid = event_id != null ? Number(event_id) : Number(getSetting('active_event_id')) || null;
  }
  const { salt, hash } = hashPassword(password);
  const info = db.prepare(
    `INSERT INTO users (username, full_name, role, salt, hash, active, created_at, event_id)
     VALUES (?,?,?,?,?,1,?,?)`
  ).run(u, full_name, role, salt, hash, now(), eid);
  // Anyone who is ever given an account joins the standing staff list, so the
  // next clinic can add them back with one click instead of re-typing them.
  rememberStaff(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
  audit(actor, 'create', 'user', info.lastInsertRowid, `${u} (${role})`);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
}

// Remove all event-scoped clinical staff for an event so the next clinic starts
// clean. Administrators (global) are never touched, and the actor can't delete
// their own account. Returns the number of accounts removed. (v1.0.7)
function clearEventStaff(actor, eventId) {
  const eid = Number(eventId);
  if (!eid) throw new Error('An event is required to clear its staff.');
  ensureUids();
  const rows = db.prepare(
    `SELECT * FROM users WHERE event_id = ? AND role != 'admin'`
  ).all(eid).filter((r) => !(actor && actor.id === r.id));
  const ids = rows.map((r) => r.id);
  const del = db.prepare('DELETE FROM users WHERE id = ?');
  const tx = db.transaction(() => {
    detachUserRefs(ids);
    // Each account carries its own password hash to every laptop, so clearing
    // staff has to travel or they simply keep signing in elsewhere.
    rows.forEach((r) => recordTombstone(r.uid, 'user', r.event_id ? uidOf('events', r.event_id) : null));
    ids.forEach((id) => del.run(id));
  });
  tx();
  audit(actor, 'clear_staff', 'event', eid, `${rows.length} staff account(s)`);
  return { deleted: rows.length };
}

function updateUser(actor, id, { full_name, role, active, password }) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new Error('User not found.');
  const fields = [];
  const vals = [];
  if (full_name != null) { fields.push('full_name = ?'); vals.push(full_name); }
  if (role != null) { fields.push('role = ?'); vals.push(role); }
  if (active != null) { fields.push('active = ?'); vals.push(active ? 1 : 0); }
  if (password) {
    const { salt, hash } = hashPassword(password);
    fields.push('salt = ?', 'hash = ?'); vals.push(salt, hash);
  }
  if (fields.length) {
    vals.push(id);
    db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  }
  // Keep the standing list in step, so a renamed volunteer or a changed
  // password is what comes back when they are added to the next clinic.
  rememberStaff(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  audit(actor, 'update', 'user', id, full_name || row.full_name);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

// Null out every reference to these user ids before deleting them, so a staff
// account that has already logged in / triaged / treated / dismissed patients
// can still be removed without hitting a foreign-key constraint. Accountability
// text (audit_log.user_name) is denormalized and stays intact.
function detachUserRefs(ids) {
  if (!ids || !ids.length) return;
  const ph = ids.map(() => '?').join(',');
  // v1.1.0: preserve the accountability name into the denormalized column BEFORE
  // clearing the id, so deleting a staff account doesn't erase (or, via sync,
  // overwrite on other devices) the record of who performed each action.
  db.prepare(`UPDATE triage SET triaged_by_name = COALESCE(triaged_by_name, (SELECT full_name FROM users WHERE id = triaged_by)) WHERE triaged_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET vitals_by_name = COALESCE(vitals_by_name, (SELECT full_name FROM users WHERE id = vitals_by)) WHERE vitals_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET routed_by_name = COALESCE(routed_by_name, (SELECT full_name FROM users WHERE id = routed_by)) WHERE routed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE treatments SET completed_by_name = COALESCE(completed_by_name, (SELECT full_name FROM users WHERE id = completed_by)) WHERE completed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE patients SET dismissed_by_name = COALESCE(dismissed_by_name, (SELECT full_name FROM users WHERE id = dismissed_by)) WHERE dismissed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE audit_log SET user_id = NULL WHERE user_id IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET triaged_by = NULL WHERE triaged_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET vitals_by = NULL WHERE vitals_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET routed_by = NULL WHERE routed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE treatments SET completed_by = NULL WHERE completed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE patients SET dismissed_by = NULL WHERE dismissed_by IN (${ph})`).run(...ids);
}

function deleteUser(actor, id) {
  ensureUids();
  // EVERY refusal is checked before anything is written. The tombstone used to
  // be recorded first, so a delete the app REFUSED — your own account, or the
  // last administrator — still published "this account is gone" to the cloud.
  // Locally nothing happened and the toast said it was refused, while every
  // other laptop deleted the account on its next sync. An admin could lock
  // themselves out of every other station without a single visible error.
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new Error('User not found.');
  if (actor && actor.id === id) throw new Error('You cannot delete your own account.');
  // Only guard against removing the last ACTIVE administrator. Deleting an
  // already-inactive admin can never leave the clinic without a usable admin.
  if (row.role === 'admin' && row.active) {
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
    if (admins <= 1) throw new Error('Cannot delete the last administrator.');
  }
  // Past every guard: now it is safe to tell the other laptops. A staff account
  // carries its own password hash, so a local-only delete would leave them able
  // to sign in everywhere else.
  const tx = db.transaction(() => {
    if (row.uid) recordTombstone(row.uid, 'user', row.event_id ? uidOf('events', row.event_id) : null);
    detachUserRefs([id]); db.prepare('DELETE FROM users WHERE id = ?').run(id);
  });
  tx();
  audit(actor, 'delete', 'user', id, row.username);
  return { deleted: true };
}

/* ------------------------------------------------------------------ */
/*  v1.6.7 — Staff directory                                           */
/*                                                                     */
/*  A staff ACCOUNT belongs to one clinic and is destroyed when that    */
/*  clinic ends. The people do not. This is the standing list of        */
/*  everyone who has ever been given an account, so setting up the next */
/*  clinic is picking names off a list instead of re-typing the team    */
/*  and inventing new passwords for volunteers who already have one.    */
/* ------------------------------------------------------------------ */

// The two shared desk logins. Deliberately the SAME username and password at
// every clinic: the front desk and the check-out table are shared stations that
// a rotating group of volunteers sits down at, and a per-person account there
// only ever meant the laptop stayed logged in as whoever opened it.
const CLINIC_ACCOUNTS = [
  { username: 'registration', full_name: 'Front Desk (Registration)', role: 'registration' },
  { username: 'checkout', full_name: 'Check-Out Desk', role: 'checkout' },
];
const CLINIC_ACCOUNT_PASSWORD = 'welcome123';

// Make sure both shared desk logins exist and can be signed into. Runs on
// startup and again every time a clinic is created, so a new clinic never has
// to have them set up by hand.
//
// They are GLOBAL (event_id NULL) on purpose: the username has to be unique
// across the whole database, and the whole point is that it is the same login
// at every clinic. That also keeps "Start fresh for next event" — which sweeps
// event-scoped staff — from deleting the desks out from under the next clinic.
//
// An account that already exists is left alone apart from being re-enabled. If
// an admin has changed one of these passwords, silently resetting it on the
// next clinic would quietly undo a deliberate decision; there is a "Reset to
// the default password" button in Staff & roles for when that is what is wanted.
function ensureClinicAccounts(actor) {
  const out = { created: [], reactivated: [] };
  for (const spec of CLINIC_ACCOUNTS) {
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(spec.username);
    if (!row) {
      const { salt, hash } = hashPassword(CLINIC_ACCOUNT_PASSWORD);
      const info = db.prepare(
        `INSERT INTO users (username, full_name, role, salt, hash, active, created_at, event_id)
         VALUES (?,?,?,?,?,1,?,NULL)`
      ).run(spec.username, spec.full_name, spec.role, salt, hash, now());
      audit(actor, 'create', 'user', info.lastInsertRowid, `${spec.username} (${spec.role}) — shared clinic login`);
      out.created.push(spec.username);
    } else if (!row.active) {
      db.prepare('UPDATE users SET active = 1 WHERE id = ?').run(row.id);
      audit(actor, 'update', 'user', row.id, `${spec.username} re-enabled for a new clinic`);
      out.reactivated.push(spec.username);
    }
  }
  return out;
}

// Is this one of the shared desk logins? Used by the UI to explain them, and by
// the password reset below.
function isClinicAccount(username) {
  return CLINIC_ACCOUNTS.some((c) => c.username === String(username || '').toLowerCase());
}

// Logins that are STATIONS rather than people, so they never belong in a
// directory of volunteers: the two shared desks, plus the bootstrap 'admin'
// account every install starts with. (Excluded from the directory only — the
// bootstrap admin is emphatically NOT resettable to the shared desk password.)
function isStationAccount(username) {
  const u = String(username || '').toLowerCase();
  return u === 'admin' || isClinicAccount(u);
}

function resetClinicAccountPassword(actor, username) {
  if (!isClinicAccount(username)) throw new Error('That is not a shared clinic login.');
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).toLowerCase());
  if (!row) throw new Error('That account does not exist yet.');
  const { salt, hash } = hashPassword(CLINIC_ACCOUNT_PASSWORD);
  db.prepare('UPDATE users SET salt = ?, hash = ?, active = 1 WHERE id = ?').run(salt, hash, row.id);
  audit(actor, 'update', 'user', row.id, `${row.username} password reset to the default`);
  return { ok: true, username: row.username, password: CLINIC_ACCOUNT_PASSWORD };
}

// Record (or refresh) a person in the standing list. Called whenever a staff
// account is created or edited, so "anyone who is ever added" is on the list
// without anybody having to maintain it.
function rememberStaff(row, eventName) {
  if (!row || !row.username) return null;
  if (isStationAccount(row.username)) return null; // a station, not a person
  const existing = db.prepare('SELECT * FROM staff_directory WHERE username = ?').get(row.username);
  const evName = eventName || (() => {
    const e = row.event_id ? db.prepare('SELECT name FROM events WHERE id = ?').get(row.event_id) : null;
    return e ? e.name : null;
  })();
  if (existing) {
    db.prepare(`UPDATE staff_directory SET full_name = ?, role = ?, salt = ?, hash = ?,
                last_event_name = COALESCE(?, last_event_name), last_used_at = ?,
                synced_rev = NULL, content_rev = NULL WHERE id = ?`)
      .run(row.full_name, row.role, row.salt, row.hash, evName, now(), existing.id);
    return existing.id;
  }
  const info = db.prepare(
    `INSERT INTO staff_directory (uid, username, full_name, role, salt, hash, last_event_name, last_used_at, times_served, created_at)
     VALUES (?,?,?,?,?,?,?,?,1,?)`
  ).run(crypto.randomUUID(), row.username, row.full_name, row.role, row.salt, row.hash, evName, now(), now());
  return info.lastInsertRowid;
}

// Seed the list from the accounts already on this computer, so upgrading does
// not start with an empty directory and lose everyone who is already set up.
function backfillStaffDirectory() {
  // A station login that an earlier run recorded as a person is dropped again —
  // WITH a tombstone. Without one, the cloud copy (v1.6.7 published these before
  // station logins were excluded) came straight back on the next sync, so
  // "Clinic Administrator" reappeared in the staff list after every restart.
  for (const r of db.prepare('SELECT id, uid, username FROM staff_directory').all()) {
    if (!isStationAccount(r.username)) continue;
    if (r.uid) recordTombstone(r.uid, 'staffdir', null);
    db.prepare('DELETE FROM staff_directory WHERE id = ?').run(r.id);
  }
  const known = new Set(db.prepare('SELECT username FROM staff_directory').all().map((r) => r.username));
  for (const u of db.prepare('SELECT * FROM users').all()) {
    if (known.has(u.username) || isStationAccount(u.username)) continue;
    rememberStaff(u);
  }
}

// The standing list, A–Z by surname, each entry saying whether that person
// already has an account on the clinic being set up.
function listStaffDirectory(eventId) {
  const evId = eventId || Number(getSetting('active_event_id')) || null;
  const accounts = db.prepare('SELECT id, username, role, active, event_id FROM users').all();
  const byName = new Map(accounts.map((a) => [a.username, a]));
  return db.prepare('SELECT * FROM staff_directory').all()
    .map((r) => {
      const acct = byName.get(r.username) || null;
      return {
        id: r.id,
        username: r.username,
        full_name: r.full_name,
        role: r.role,
        last_event_name: r.last_event_name || null,
        last_used_at: r.last_used_at || null,
        times_served: r.times_served || 0,
        has_password: !!(r.salt && r.hash),
        // On the clinic being set up right now?
        on_event: !!(acct && evId && acct.event_id === evId),
        // Where their account lives, if they have one — the difference between
        // "already here", "an administrator, everywhere" and "on another
        // clinic", which are three quite different things to be told.
        account_scope: !acct ? null
          : (evId && acct.event_id === evId) ? 'this_event'
            : (acct.event_id == null ? 'global' : 'other_event'),
        taken_elsewhere: !!(acct && !(evId && acct.event_id === evId)),
        account_id: acct ? acct.id : null,
      };
    })
    .sort(byStaffName);
}

// Surname first, the way a register reads. Falls back to the whole name when
// there is only one word.
function byStaffName(a, b) {
  const key = (r) => {
    const parts = String(r.full_name || '').trim().split(/\s+/);
    const last = parts.length > 1 ? parts[parts.length - 1] : parts[0] || '';
    return (last + ' ' + parts.slice(0, -1).join(' ')).trim().toLowerCase();
  };
  return key(a).localeCompare(key(b), undefined, { sensitivity: 'base' });
}

// Give someone from the standing list an account on this clinic. Their existing
// password is carried over so a returning volunteer signs in exactly as before;
// passing a password sets a new one.
function addStaffFromDirectory(actor, { id, role, event_id, password } = {}) {
  const entry = db.prepare('SELECT * FROM staff_directory WHERE id = ?').get(id);
  if (!entry) throw new Error('That person is no longer in the staff list.');
  const useRole = role || entry.role;
  if (!ROLES.includes(useRole)) throw new Error('Invalid role.');
  // Same rule as creating an account by hand: administrators are global, every
  // other role belongs to the clinic being set up.
  const evId = useRole === 'admin'
    ? null
    : (event_id != null ? Number(event_id) : Number(getSetting('active_event_id')) || null);
  if (!evId && useRole !== 'admin') throw new Error('Set a clinic active first, then add staff to it.');

  const clash = db.prepare('SELECT * FROM users WHERE username = ?').get(entry.username);
  if (clash) {
    if (evId && clash.event_id === evId) throw new Error(`${entry.full_name} is already on this clinic.`);
    if (!evId && clash.event_id == null) throw new Error(`${entry.full_name} already has an account.`);
    throw new Error(`The username “${entry.username}” is in use by another account. Edit that account instead, or add ${entry.full_name} with a different username.`);
  }
  let salt = entry.salt, hash = entry.hash;
  if (password) ({ salt, hash } = hashPassword(password));
  if (!salt || !hash) throw new Error(`${entry.full_name} has no saved password — set one when adding them.`);

  const info = db.prepare(
    `INSERT INTO users (username, full_name, role, salt, hash, active, created_at, event_id)
     VALUES (?,?,?,?,?,1,?,?)`
  ).run(entry.username, entry.full_name, useRole, salt, hash, now(), evId);
  const ev = evId ? db.prepare('SELECT name FROM events WHERE id = ?').get(evId) : null;
  db.prepare(`UPDATE staff_directory SET role = ?, salt = ?, hash = ?, last_event_name = ?,
              last_used_at = ?, times_served = times_served + 1, synced_rev = NULL, content_rev = NULL
              WHERE id = ?`)
    .run(useRole, salt, hash, ev ? ev.name : null, now(), entry.id);
  audit(actor, 'create', 'user', info.lastInsertRowid, `${entry.username} (${useRole}) added from the staff list`);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
}

// Take someone off the standing list for good — they have left the organisation.
// Their account, if they have one on the current clinic, is untouched; removing
// that is the separate, deliberate delete on the team table.
function forgetStaff(actor, id) {
  const entry = db.prepare('SELECT * FROM staff_directory WHERE id = ?').get(id);
  if (!entry) throw new Error('That person is no longer in the staff list.');
  ensureUids();
  const fresh = db.prepare('SELECT * FROM staff_directory WHERE id = ?').get(id);
  if (fresh && fresh.uid) recordTombstone(fresh.uid, 'staffdir', null);
  db.prepare('DELETE FROM staff_directory WHERE id = ?').run(id);
  audit(actor, 'delete', 'user', null, `${entry.full_name} removed from the staff list`);
  return { deleted: true };
}

/* ------------------------------------------------------------------ */
/*  Events                                                             */
/* ------------------------------------------------------------------ */

function listEvents() {
  const rows = db.prepare('SELECT * FROM events ORDER BY active DESC, created_at DESC').all();
  // Per-event public pre-registration link: patients open it ahead of time, fill
  // the check-in questions, and the submission is routed into THIS event. The
  // link lives on the same cloud server the app already syncs against.
  const base = (getSyncMeta().url || '').replace(/\/+$/, '');
  return rows.map((e) => ({
    ...e,
    active: !!e.active,
    patient_count: db.prepare('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?').get(e.id).n,
    prereg_url: (base && e.uid) ? `${base}/checkin/${e.uid}` : null,
  }));
}

// `activate` (default true) makes the new clinic the one the app is ON.
//
// It used to create the event and leave the PREVIOUS clinic active, with only a
// toast asking the admin to go and press "Set active". Miss that and every
// station still showed last clinic's patients, the dashboard still counted them,
// and — worst of all — new check-ins were silently filed into the old clinic.
// That is the "patients carry over into the new clinic" bug: starting a clinic
// now moves the app to it, and because the selection is a globally-ordered
// stamp, every other laptop follows on its next sync.
function createEvent(actor, { name, location, start_date, end_date, languages, activate = true }) {
  if (!name) throw new Error('Event name is required.');
  const info = db.prepare(
    `INSERT INTO events (name, location, start_date, end_date, languages, active, created_at)
     VALUES (?,?,?,?,?,1,?)`
  ).run(name, location || '', start_date || today(), end_date || '', languages || 'en,es', now());
  // Every clinic needs a front desk and a check-out table on day one. Both are
  // shared stations with the same login at every clinic, so they are set up
  // here rather than left to be remembered on the morning.
  ensureClinicAccounts(actor);
  audit(actor, 'create', 'event', info.lastInsertRowid, name);
  if (activate) setActiveEvent(actor, info.lastInsertRowid);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(info.lastInsertRowid);
}

function setActiveEvent(actor, id) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  if (!e.active) throw new Error('That event is turned off. Reactivate it first.');
  // Stamp this event as the clinic's current selection with a globally-ordered
  // stamp (monotonic time + device id). The event with the greatest selected_at
  // that is still turned on is the active event on EVERY laptop — so "Set active"
  // now propagates through cloud sync instead of staying local to this computer.
  // Past every clinic's last "Set active", so the newest choice wins whatever
  // the clock of the laptop that made an earlier one said (v1.15.0).
  // (Past every clinic record's own stamp too: a clinic finished elsewhere
  // has its choice cleared, but its record was stamped after that choice.)
  const last = db.prepare("SELECT MAX(selected_at) AS pick, MAX(updated_at) AS rec FROM events").get() || {};
  db.prepare('UPDATE events SET selected_at = ? WHERE id = ?').run(stampAfter(maxStamp(last.pick, last.rec)), id);
  persistStamp();
  // A deliberate choice ends the "nothing is selected" state a finish left behind.
  setSetting('active_event_cleared_at', '');
  setSetting('active_event_id', String(id));
  audit(actor, 'select', 'event', id, e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

function updateEvent(actor, id, { name, location, start_date, end_date, languages }) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  db.prepare(
    `UPDATE events SET name=?, location=?, start_date=?, end_date=?, languages=? WHERE id=?`
  ).run(name ?? e.name, location ?? e.location, start_date ?? e.start_date, end_date ?? e.end_date, languages ?? e.languages, id);
  audit(actor, 'update', 'event', id, name || e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

// Turn an event on/off. Turning off the active event re-resolves the clinic's
// active event (the most recently selected event that is still on).
function setEventActive(actor, id, active) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  db.prepare('UPDATE events SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
  resolveActiveEvent();
  audit(actor, active ? 'activate' : 'deactivate', 'event', id, e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

// v1.9.0: open or close a clinic's PUBLIC pre-registration link on its own.
// This is the deliberate control the link has always needed. It is NOT the same
// decision as "which clinic is running": a clinic three weeks out can be taking
// sign-ups while today's clinic is the one live on the stations, and closing a
// link never changes which clinic a walk-in is filed into.
function setEventPreregOpen(actor, id, open) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  db.prepare('UPDATE events SET prereg_open = ? WHERE id = ?').run(open ? 1 : 0, id);
  // No dirty-marking needed: prereg_open is in SYNC_COLS.event, so the next
  // collectSyncRows sees a different content signature and pushes the row.
  audit(actor, open ? 'prereg_open' : 'prereg_close', 'event', id, e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

function deleteEvent(actor, id, { force } = {}) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  const count = db.prepare('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?').get(id).n;
  if (count > 0 && !force) {
    throw new Error(`This event has ${count} patient record(s). Turn it off instead, or confirm permanent deletion.`);
  }
  // Cascade: patients -> (triage/treatments/consents/xrays cascade via FK ON DELETE CASCADE).
  // The local cascade has no cloud counterpart, so every row has to be
  // tombstoned by hand or the whole clinic survives on the other stations.
  ensureUids();
  // Keep the de-identified totals even here. Deleting an event is the one
  // destructive action NOT gated behind an export, so silently discarding the
  // clinic's figures with it is the worst possible default.
  if (count > 0) captureEventSummary(actor, id);
  const tx = db.transaction(() => {
    for (const p of db.prepare('SELECT id FROM patients WHERE event_id = ?').all(id)) tombstonePatient(p.id);
    recordTombstone(e.uid, 'event', null);
    db.prepare('DELETE FROM patients WHERE event_id = ?').run(id);
    db.prepare('DELETE FROM events WHERE id = ?').run(id);
  });
  tx();
  if (Number(getSetting('active_event_id')) === id) resolveActiveEvent();
  audit(actor, 'delete', 'event', id, `${e.name} (+${count} patients)`);
  return { deleted: true, patients: count };
}

// Recompute which event this laptop is on, keeping it in step with every other
// laptop: the ON event with the greatest selected_at (a globally-ordered stamp)
// wins, so a "Set active" done on ANY computer becomes the active event here once
// it syncs. Falls back to the current local event, then any active event.
// `strict` drops the last-resort fallback. After a clinic is finished or its
// records are removed, falling back to "the newest event that happens to still
// be switched on" quietly moved every station onto a PREVIOUS clinic — and the
// next walk-in was filed there. With no deliberately-selected clinic left, it is
// safer to have none: check-in then says so plainly instead of misfiling.
// The newest "Set active" this laptop knows of. A clinic finished here clears
// everything chosen up to it; a later choice, made anywhere, is stamped past it
// (setEventActive), so it counts whatever any laptop's clock says. (v1.15.0:
// it was this laptop's clock, so a clinic chosen on a laptop whose clock ran
// fast still counted after the finish.)
function pickHorizon() {
  const r = db.prepare("SELECT MAX(selected_at) AS m FROM events WHERE selected_at IS NOT NULL AND selected_at != ''").get();
  return (r && r.m) || stampNow();
}
function resolveActiveEvent({ strict = false } = {}) {
  // When a clinic is finished we record WHEN. Older clinics that are still
  // switched on carry an older selected_at, so without this the app quietly fell
  // back to one of them and the next walk-in was filed there. A selection made
  // on ANY laptop after the finish still wins, so cross-station "Set active"
  // keeps working — it just has to be a deliberate, more recent choice.
  const clearedAt = getSetting('active_event_cleared_at') || '';
  const chosen = db.prepare(
    `SELECT id FROM events WHERE active = 1 AND selected_at IS NOT NULL AND selected_at != ''
       AND (? = '' OR selected_at > ?) ORDER BY selected_at DESC LIMIT 1`
  ).get(clearedAt, clearedAt);
  if (chosen) { setSetting('active_event_id', String(chosen.id)); return chosen.id; }
  if (strict || clearedAt) { setSetting('active_event_id', ''); return null; }
  // No event was ever explicitly selected — keep a valid, still-on local event.
  const curId = Number(getSetting('active_event_id'));
  if (curId && db.prepare('SELECT 1 FROM events WHERE id = ? AND active = 1').get(curId)) return curId;
  const fallback = db.prepare('SELECT id FROM events WHERE active = 1 ORDER BY created_at DESC LIMIT 1').get();
  setSetting('active_event_id', fallback ? String(fallback.id) : '');
  return fallback ? fallback.id : null;
}

function getActiveEvent() {
  const id = getSetting('active_event_id');
  if (!id) return null;
  return db.prepare('SELECT * FROM events WHERE id = ?').get(Number(id)) || null;
}

/* ------------------------------------------------------------------ */
/*  Patients & intake                                                  */
/* ------------------------------------------------------------------ */

function ageFromDob(dob) {
  if (!dob) return null;
  const d = new Date(dob);
  if (isNaN(d)) return null;
  const diff = Date.now() - d.getTime();
  return Math.floor(diff / (365.25 * 24 * 3600 * 1000));
}

function rowToPatient(p) {
  if (!p) return null;
  return {
    ...p,
    age: ageFromDob(p.dob),
    demographics: safeJson(p.demographics, {}),
    medical_history: safeJson(p.medical_history, {}),
    dental_history: safeJson(p.dental_history, {}),
  };
}

// What the patient said they need decides who they see, so nobody has to pick a
// station by hand: a cleaning is hygienist work; a filling or an extraction is
// dentist work. Returns null for an unrecognised/absent answer, which leaves the
// choice to the EMT exactly as before.
const VISIT_ROUTE = {
  cleaning: 'hygienist',
  filling: 'dentist',
  extraction_pain: 'dentist',
  extraction_no_pain: 'dentist',
};
function routeFromVisitType(visitType) {
  return VISIT_ROUTE[String(visitType || '')] || null;
}
// An extraction is the only answer that also needs the oral-surgery consent.
function visitNeedsSurgeryConsent(visitType) {
  return String(visitType || '').startsWith('extraction');
}

function createPatient(actor, data) {
  // A check-in belongs to the clinic that is RUNNING. If the stored selection has
  // gone stale — the clinic was finished, turned off, or deleted on another
  // laptop — re-resolve rather than filing a live patient into a closed clinic
  // where nobody would ever see them again.
  let eventId = Number(getSetting('active_event_id'));
  const open = eventId ? db.prepare('SELECT id FROM events WHERE id = ? AND active = 1').get(eventId) : null;
  if (!open) eventId = resolveActiveEvent();
  if (!eventId) throw new Error('No clinic is open. Ask an admin to create or reactivate one before checking anyone in.');
  const d = data || {};
  // Hard guard: never persist a nameless patient (defense-in-depth against any
  // intake bug — this is what produced the empty legacy records).
  if (!(d.first_name || '').trim() || !(d.last_name || '').trim()) {
    throw new Error('Patient first and last name are required.');
  }
  const info = db.prepare(
    `INSERT INTO patients
       (event_id, language, first_name, last_name, dob, gender, phone, email,
        demographics, medical_history, dental_history, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    eventId,
    d.language || 'en',
    (d.first_name || '').trim(),
    (d.last_name || '').trim(),
    d.dob || null,
    d.gender || null,
    d.phone || null,
    d.email || null,
    JSON.stringify(d.demographics || {}),
    JSON.stringify(d.medical_history || {}),
    JSON.stringify(d.dental_history || {}),
    'checked_in',
    now(),
    now()
  );
  const id = info.lastInsertRowid;

  // Auto-create an empty triage row so the patient appears in the queue.
  // v1.2.0: the patient chooses dentist or hygienist at check-in (their intended
  // provider). We store that choice on the triage row now, but the patient stays
  // status 'checked_in' — they appear ONLY in the EMT/nurse queue until the EMT
  // records vitals and signs them off into the chosen clinical queue.
  // v1.5.24: if no station was picked explicitly, derive it from what the patient
  // said they need — cleaning to the hygienist, filling/extraction to the dentist.
  const intendedRoute = ['dentist', 'hygienist'].includes(d.route)
    ? d.route
    : routeFromVisitType(d.dental_history && d.dental_history.visit_type);
  db.prepare(
    `INSERT INTO triage (patient_id, complaint, status, route) VALUES (?,?, 'waiting', ?)`
  ).run(id, (d.dental_history && d.dental_history.reason) || null, intendedRoute);

  // Persist consents
  (d.consents || []).forEach((c) => addConsent(id, c));

  audit(actor || { id: null, full_name: 'kiosk' }, 'create', 'patient', id,
    `${d.first_name || ''} ${d.last_name || ''}`.trim());
  return getPatient(id);
}

// Returning patient: start a NEW visit (new patient row) in the active event,
// pre-filled from an existing record so the front desk doesn't re-type. Carries
// demographics + medical history; the visit-specific bits (reason / what they
// need / prior signed consents) start fresh so this visit is captured cleanly.
function startVisitFromExisting(actor, sourceId) {
  const src = getPatient(sourceId);
  if (!src) throw new Error('Patient not found.');
  const dental = Object.assign({}, src.dental_history || {});
  delete dental.reason; delete dental.visit_type; delete dental.may_need_extraction;
  // Facts about the PREVIOUS visit, not the person. Copied wholesale, a returning
  // walk-in who once signed up online was listed as "Pre-reg", offered a
  // No-show button, and swept up by the end-of-clinic no-show sweep.
  const demo = Object.assign({}, src.demographics || {});
  delete demo.preregistered; delete demo.prereg_at; delete demo.no_show_at; delete demo.no_show_by_name;
  return createPatient(actor, {
    first_name: src.first_name, last_name: src.last_name, dob: src.dob, gender: src.gender,
    phone: src.phone, email: src.email, language: src.language,
    demographics: demo, medical_history: src.medical_history || {},
    dental_history: dental, consents: [],
  });
}

function updatePatient(actor, id, data) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  const d = data || {};
  // Same guard as createPatient: never let an edit blank the patient's name
  // (an explicit '' is not caught by ??), which reintroduces nameless records.
  const first = (d.first_name ?? p.first_name);
  const last = (d.last_name ?? p.last_name);
  if (!String(first || '').trim() || !String(last || '').trim()) {
    throw new Error('Patient first and last name are required.');
  }
  db.prepare(
    `UPDATE patients SET
       language=?, first_name=?, last_name=?, dob=?, gender=?, phone=?, email=?,
       demographics=?, medical_history=?, dental_history=?, updated_at=?
     WHERE id=?`
  ).run(
    d.language || p.language,
    first,
    last,
    d.dob ?? p.dob,
    d.gender ?? p.gender,
    d.phone ?? p.phone,
    d.email ?? p.email,
    JSON.stringify(d.demographics || safeJson(p.demographics, {})),
    JSON.stringify(d.medical_history || safeJson(p.medical_history, {})),
    JSON.stringify(d.dental_history || safeJson(p.dental_history, {})),
    now(),
    id
  );
  audit(actor, 'update', 'patient', id, null);
  return getPatient(id);
}

function addConsent(patientId, c) {
  db.prepare(
    `INSERT INTO consents (patient_id, type, version, language, signer_name, relationship, signature_png, signed_at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(
    patientId,
    c.type,
    c.version || `${c.type}-${c.language || 'en'}-v1`,
    c.language || 'en',
    c.signer_name || '',
    c.relationship || '',
    c.signature_png || '',
    c.signed_at || now()
  );
}

// Prior visits for the same person (matched by name + DOB) across all events —
// the returning-patient / continuity-of-care history.
function patientHistory(patientId) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(patientId);
  if (!p) return [];
  const rows = db.prepare(
    `SELECT pt.id, pt.created_at, pt.status, e.name AS event_name
     FROM patients pt JOIN events e ON e.id = pt.event_id
     WHERE pt.id != ? AND lower(pt.first_name) = lower(?) AND lower(pt.last_name) = lower(?)
       AND (pt.dob = ? OR (? IS NULL))
     ORDER BY pt.created_at DESC`
  ).all(patientId, p.first_name, p.last_name, p.dob, p.dob);
  return rows.map((r) => {
    const tr = db.prepare("SELECT checklist FROM triage WHERE patient_id = ?").get(r.id);
    const tx = db.prepare('SELECT fillings, extractions, cleaning FROM treatments WHERE patient_id = ?').get(r.id);
    let summary = [];
    if (tx) {
      const f = safeJson(tx.fillings, []).length, x = safeJson(tx.extractions, []).length;
      const c = Object.values(safeJson(tx.cleaning, {})).some(Boolean);
      if (f) summary.push(`${f} filling(s)`);
      if (x) summary.push(`${x} extraction(s)`);
      if (c) summary.push('cleaning');
    }
    return { id: r.id, event_name: r.event_name, created_at: r.created_at, status: r.status, summary: summary.join(', ') || '—' };
  });
}

// Record that a row was deleted, so the deletion reaches the cloud and every
// other station instead of the record simply being pulled back. Every delete
// path must call this — a DELETE without one is a local-only illusion.
function recordTombstone(uid, entity, eventUid) {
  if (!uid) return;
  db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
     VALUES (?,?,?,?,NULL,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at`
  ).run(uid, entity, eventUid || null, stampToDelete(entity, uid), now());
}

function tombstonePatient(id) {
  const p = db.prepare('SELECT id, uid, event_id FROM patients WHERE id = ?').get(id);
  if (!p) return;
  ensureUids();
  const evUid = p.event_id ? uidOf('events', p.event_id) : null;
  const tomb = db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
     VALUES (?,?,?,?,NULL,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at`
  );
  for (const [table, entity] of [['triage', 'triage'], ['treatments', 'treatment'], ['consents', 'consent'], ['xrays', 'xray']]) {
    for (const c of db.prepare(`SELECT uid FROM ${table} WHERE patient_id = ?`).all(id)) {
      if (c.uid) tomb.run(c.uid, entity, evUid, stampToDelete(entity, c.uid), now());
    }
  }
  const fresh = db.prepare('SELECT uid FROM patients WHERE id = ?').get(id);
  if (fresh && fresh.uid) tomb.run(fresh.uid, 'patient', evUid, stampToDelete('patient', fresh.uid), now());
}

function deletePatient(actor, id) {
  // Record the deletion BEFORE the rows go, so it reaches the cloud and the
  // other stations instead of the record simply being pulled back.
  tombstonePatient(id);
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  // triage/treatments/consents/xrays cascade via FK ON DELETE CASCADE.
  db.prepare('DELETE FROM patients WHERE id = ?').run(id);
  audit(actor, 'delete', 'patient', id, `${p.first_name} ${p.last_name}`.trim());
  return { deleted: true };
}

// Records left empty by the v1.0 intake bug (no name + empty histories).
function listIncompletePatients() {
  return db.prepare(
    `SELECT p.id, p.first_name, p.last_name, p.created_at, e.name AS event_name
     FROM patients p JOIN events e ON e.id = p.event_id
     WHERE (trim(coalesce(p.first_name,'')) = '' OR trim(coalesce(p.last_name,'')) = '')
        OR (p.demographics = '{}' AND p.medical_history = '{}' AND p.dental_history = '{}')
     ORDER BY p.created_at`
  ).all();
}

function deleteIncompletePatients(actor) {
  const rows = listIncompletePatients();
  const del = db.prepare('DELETE FROM patients WHERE id = ?');
  const tx = db.transaction(() => { rows.forEach((r) => { tombstonePatient(r.id); del.run(r.id); }); });
  tx();
  audit(actor, 'cleanup', 'patient', null, `${rows.length} incomplete record(s)`);
  return { deleted: rows.length };
}

function getPatient(id) {
  const p = rowToPatient(db.prepare('SELECT * FROM patients WHERE id = ?').get(id));
  if (!p) return null;
  p.consents = db.prepare('SELECT * FROM consents WHERE patient_id = ? ORDER BY signed_at').all(id);
  const tr = db.prepare('SELECT * FROM triage WHERE patient_id = ?').get(id);
  p.triage = tr ? { ...tr, flags: safeJson(tr.flags, []), checklist: safeJson(tr.checklist, {}), teeth: safeJson(tr.teeth, []), teeth_notes: safeJson(tr.teeth_notes, {}), emt_review: safeJson(tr.emt_review, {}), bp_rechecks: safeJson(tr.bp_rechecks, []), station_notes: safeJson(tr.station_notes, []) || [], emt_signed_off: !!tr.emt_signed_off } : null;
  const t = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(id);
  p.treatment = t
    ? {
        ...t,
        locked: !!t.locked,
        fillings: safeJson(t.fillings, []),
        extractions: safeJson(t.extractions, []),
        cleaning: safeJson(t.cleaning, {}),
        anesthetic: safeJson(t.anesthetic, []),
        addenda: safeJson(t.addenda, []),
      }
    : null;
  p.xrays = db.prepare('SELECT id, station, note, created_at FROM xrays WHERE patient_id = ?').all(id);
  p.event = db.prepare('SELECT * FROM events WHERE id = ?').get(p.event_id);
  // v1.0.6 accountability: resolve the staff name for each recorded action.
  // v1.1.0: prefer the denormalized *_by_name column (set by cloud sync from
  // another device) so accountability survives across stations; fall back to
  // resolving the local user id for rows created on this device.
  const nameOf = (uid) => { if (!uid) return null; const u = db.prepare('SELECT full_name FROM users WHERE id = ?').get(uid); return u ? u.full_name : null; };
  p.triaged_by_name = tr ? (tr.triaged_by_name || nameOf(tr.triaged_by)) : null;
  p.vitals_by_name = tr ? (tr.vitals_by_name || nameOf(tr.vitals_by)) : null;
  p.routed_by_name = tr ? (tr.routed_by_name || nameOf(tr.routed_by)) : null;
  p.completed_by_name = t ? (t.completed_by_name || nameOf(t.completed_by)) : null;
  p.dismissed_by_name = p.dismissed_by_name || nameOf(p.dismissed_by);
  return p;
}

/* ------------------------------------------------------------------ */
/*  v1.0.6: vitals, consent teeth, dismissal, audit, USB import        */
/* ------------------------------------------------------------------ */

const toIntOrNull = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };

// EMT / staff-measured vitals stored (with accountability) on the triage row.
/* ------------------------------------------------------------------ */
/*  Station handover notes                                             */
/* ------------------------------------------------------------------ */

// Which station a note came from, decided by the role of whoever wrote it.
// NEVER passed in from the screen: a label saying "Front desk" is only worth
// reading if it cannot be typed by hand — the same reason triaged_by is derived
// from the actor rather than a signature field.
const STATION_BY_ROLE = {
  registration: 'Front desk',
  emt: 'Vitals',
  admin: 'Admin',
};
const STATION_NOTE_MAX = 500;   // "a short note", enforced rather than asked for
const STATION_NOTE_KEEP = 20;   // a runaway list would travel in every sync push

// A short concern from the front desk or the vitals station, for whoever sees
// the patient next.
//
// APPEND-ONLY, deliberately. Two stations write here and neither can see the
// other's screen; a single editable field is the exact shape that let a second
// dentist silently destroy the first one's triage findings (v1.11.0). Nothing
// here can overwrite anything, so that failure is not available.
// Just the notes, for a screen that has no business reading the whole chart.
// The front desk does not hold patients:get — widening THAT so the desk could
// show two lines of handover would hand them the clinical record as well.
function listStationNotes(patientId) {
  const tr = db.prepare('SELECT station_notes FROM triage WHERE patient_id = ?').get(patientId);
  return tr ? (safeJson(tr.station_notes, []) || []) : [];
}

function addStationNote(actor, patientId, note) {
  const text = String(note == null ? '' : note).trim();
  if (!text) throw new Error('Write the note before adding it.');
  const pt = db.prepare('SELECT id FROM patients WHERE id = ?').get(patientId);
  if (!pt) throw new Error('Patient not found.');
  const station = STATION_BY_ROLE[actor && actor.role] || 'Clinic';
  // The front desk may write before anyone has taken vitals, so the triage row
  // is created here if it does not exist yet — exactly as saveVitals does.
  let tr = db.prepare('SELECT station_notes FROM triage WHERE patient_id = ?').get(patientId);
  if (!tr) {
    db.prepare("INSERT INTO triage (patient_id, status) VALUES (?, 'waiting')").run(patientId);
    tr = db.prepare('SELECT station_notes FROM triage WHERE patient_id = ?').get(patientId);
  }
  const list = safeJson(tr.station_notes, []) || [];
  list.push({
    note: text.slice(0, STATION_NOTE_MAX),
    station,
    by: actor ? actor.id : null,
    by_name: actor ? actor.full_name : null,
    at: now(),
  });
  const kept = list.slice(-STATION_NOTE_KEEP);
  db.prepare('UPDATE triage SET station_notes = ? WHERE patient_id = ?')
    .run(JSON.stringify(kept), patientId);
  audit(actor, 'station_note', 'patient', patientId, `${station}: ${text.slice(0, 120)}`);
  // The notes alone, never the patient: this channel is open to the front desk.
  return { patient_id: patientId, station_notes: kept };
}

function saveVitals(actor, patientId, data) {
  refuseNoShow(patientId, 'have vitals recorded');
  const tr = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  const d = data || {};
  const sys = toIntOrNull(d.bp_systolic), dia = toIntOrNull(d.bp_diastolic), hr = toIntOrNull(d.heart_rate);
  // Only treat this as a vitals write when at least one vitals key is present, so
  // a review-only or blood-thinner-only save never nulls out previously recorded
  // vitals (or reassigns vitals_by/vitals_at to the wrong actor).
  const hasVitals = ['bp_systolic', 'bp_diastolic', 'heart_rate'].some((k) => Object.prototype.hasOwnProperty.call(d, k));
  // Blood-thinner confirmation is optional and only written when the key is
  // present, so a plain vitals save never clears a previously recorded answer.
  const hasBT = Object.prototype.hasOwnProperty.call(d, 'blood_thinner');
  const bt = hasBT ? (d.blood_thinner || null) : null;
  const btd = hasBT ? (d.blood_thinner_detail || null) : null;
  if (!tr) {
    db.prepare(`INSERT INTO triage (patient_id, status, bp_systolic, bp_diastolic, heart_rate, vitals_by, vitals_at, blood_thinner, blood_thinner_detail)
                VALUES (?, 'waiting', ?, ?, ?, ?, ?, ?, ?)`).run(patientId, sys, dia, hr, hasVitals && actor ? actor.id : null, hasVitals ? now() : null, bt, btd);
  } else {
    if (hasVitals) {
      db.prepare('UPDATE triage SET bp_systolic=?, bp_diastolic=?, heart_rate=?, vitals_by=?, vitals_at=? WHERE patient_id=?')
        .run(sys, dia, hr, actor ? actor.id : null, now(), patientId);
    }
    if (hasBT) db.prepare('UPDATE triage SET blood_thinner=?, blood_thinner_detail=? WHERE patient_id=?').run(bt, btd, patientId);
  }
  // v1.2.0: the EMT's yes/no confirmations, stored only when at least one answer
  // is present so a blank/plain save never wipes a previously filled review.
  if (Object.prototype.hasOwnProperty.call(d, 'emt_review') && d.emt_review && typeof d.emt_review === 'object' && Object.keys(d.emt_review).length) {
    db.prepare('UPDATE triage SET emt_review=? WHERE patient_id=?').run(JSON.stringify(d.emt_review), patientId);
  }
  // Up to 2 additional BP re-checks (only written when the key is present, so a
  // plain save never wipes them). Each keeps only the vitals fields.
  if (Object.prototype.hasOwnProperty.call(d, 'bp_rechecks') && Array.isArray(d.bp_rechecks)) {
    const cleaned = d.bp_rechecks
      .map((r) => ({ bp_systolic: toIntOrNull(r.bp_systolic), bp_diastolic: toIntOrNull(r.bp_diastolic), heart_rate: toIntOrNull(r.heart_rate) }))
      .filter((r) => r.bp_systolic != null || r.bp_diastolic != null || r.heart_rate != null)
      .slice(0, 2);
    db.prepare('UPDATE triage SET bp_rechecks=? WHERE patient_id=?').run(JSON.stringify(cleaned), patientId);
  }
  audit(actor, 'vitals', 'patient', patientId, `${sys == null ? '—' : sys}/${dia == null ? '—' : dia} HR ${hr == null ? '—' : hr}${hasBT ? ' · thinner:' + (bt || 'no') : ''}`);
  return getPatient(patientId);
}

// v1.0.9: the EMT station sends the patient onward after vitals — to the
// dentist, the hygienist, or both. This is what moves a patient into the
// treatment queues (patients.status 'triaged' is the legacy value the doctor
// and dashboard queues already key on, so routing reuses it).
const ROUTES = ['dentist', 'hygienist', 'both'];
// v1.5.24: vitals are a hard gate. A patient cannot reach a treatment chair
// without a blood pressure or pulse on file — the reading is what tells the
// dentist whether it is safe to give anaesthetic or extract, so a visit that
// skips it is not safe to treat. Enforced here rather than in the UI so every
// path (EMT station, admin override, sync) obeys the same rule.
function hasVitalsRecorded(patientId) {
  const tr = db.prepare('SELECT bp_systolic, heart_rate FROM triage WHERE patient_id = ?').get(patientId);
  return !!(tr && (tr.bp_systolic != null || tr.heart_rate != null));
}
function requireVitals(patientId) {
  if (!hasVitalsRecorded(patientId)) {
    throw new Error('Vitals have not been recorded yet. This patient must have their blood pressure or pulse taken at the vitals station before they can go to the dentist or hygienist.');
  }
}
function routePatient(actor, patientId, route) {
  if (!ROUTES.includes(route)) throw new Error('Choose where the patient goes next: dentist, hygienist, or both.');
  refuseNoShow(patientId, 'be sent to a station');
  requireVitals(patientId);
  // The consent gate used to live only on the Arrivals screen — but Arrivals is
  // a separate confirmation step that can be skipped, and the vitals station
  // routes patients straight to a clinician. An unsigned patient could reach the
  // chair through that door. Checked here so every path is gated.
  requireConsents(patientId);
  const tr = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  if (!tr) {
    db.prepare(`INSERT INTO triage (patient_id, status, route, routed_by, routed_at, emt_signed_off)
                VALUES (?, 'ready', ?, ?, ?, 1)`).run(patientId, route, actor ? actor.id : null, now());
  } else {
    db.prepare(`UPDATE triage SET route=?, routed_by=?, routed_at=?, emt_signed_off=1,
                  status = CASE WHEN status IN ('completed','in_treatment') THEN status ELSE 'ready' END
                WHERE patient_id=?`).run(route, actor ? actor.id : null, now(), patientId);
  }
  // Routing IS the EMT sign-off: it moves the patient out of the vitals queue and
  // into the chosen clinical queue (checked_in -> triaged). Re-routing later
  // (dentist <-> hygienist transfer) keeps whatever clinical status they're in.
  db.prepare("UPDATE patients SET status='triaged', updated_at=? WHERE id=? AND status='checked_in'").run(now(), patientId);
  audit(actor, 'route', 'patient', patientId, route);
  return getPatient(patientId);
}

// Refuse to send a patient onward until the consents their visit needs are
// actually signed. Shared by the Arrivals desk and by routePatient so the two
// can never disagree about who is allowed through.
function requireConsents(patientId) {
  const r = arrivalReadiness(patientId);
  if (!r.general_signed) {
    throw new Error('The general consent has not been signed yet. Have the patient sign it before sending them through.');
  }
  if (r.needs_surgery_consent && !r.surgery_signed) {
    throw new Error('This patient is here for an extraction, so the Oral Surgery consent must be signed too.');
  }
}

// What still stands between this patient and being seen: the consents their
// visit needs, and a station to send them to. Used by the front desk's arrivals
// list and by confirmArrival below, so the screen and the guard can never
// disagree about what is missing.
function arrivalReadiness(patientId) {
  const p = db.prepare('SELECT id, dental_history, arrived_at FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  const dental = safeJson(p.dental_history, {}) || {};
  const consents = db.prepare('SELECT type, signature_png FROM consents WHERE patient_id = ?').all(patientId);
  // A consent counts only when it carries an actual signature — an unsigned row
  // is a form that was opened, not a consent that was given.
  const signed = (type) => consents.some((c) => c.type === type && String(c.signature_png || '').trim().length > 0);
  const tr = db.prepare('SELECT route FROM triage WHERE patient_id = ?').get(patientId);
  const needsSurgery = visitNeedsSurgeryConsent(dental.visit_type);
  const route = (tr && tr.route) || routeFromVisitType(dental.visit_type) || null;
  return {
    patient_id: patientId,
    visit_type: dental.visit_type || null,
    general_signed: signed('general'),
    needs_surgery_consent: needsSurgery,
    surgery_signed: needsSurgery ? signed('oral_surgery') : true,
    route,
    arrived_at: p.arrived_at || null,
    get ready() { return this.general_signed && this.surgery_signed && !!this.route; },
  };
}

// The front desk marking a patient as physically present and ready to be seen.
// Deliberately refuses when a required consent is unsigned or no station is
// assigned — this is the last checkpoint before a patient enters clinical care.
/* ------------------------------------------------------------------ */
/*  No-shows                                                           */
/* ------------------------------------------------------------------ */

// A patient who signed up online and never came.
//
// Until v1.13.0 there was no such thing, so a pre-registration that never
// walked in sat at 'checked_in' forever — and summarize() counts every row as a
// patient SEEN. Sixteen no-shows at one Sandy clinic went into the grant figures
// as sixteen people treated, on the Reports screen, in the totals kept when the
// clinic is finished, on the coordinator PDF and in the Excel export.
//
// It is a status, not a column: `status` already travels in sync, so marking
// someone changes their row's content and nothing else — no SYNC_COLS change,
// no re-baseline. Who marked them, and when, goes in demographics beside
// `preregistered`, which is the same kind of workflow fact and already lives
// there. It is reversible, because the person may simply be late.
const NO_SHOW = 'no_show';

// Every path that would move a patient onward refuses a no-show instead of
// quietly accepting it. Without this, check-out, vitals, triage and treatment
// all FAILED OPEN: a no-show could be checked out and counted as a visit.
function refuseNoShow(patientId, doing) {
  const p = db.prepare('SELECT status, first_name, last_name FROM patients WHERE id = ?').get(patientId);
  if (p && p.status === NO_SHOW) {
    throw new Error(`${`${p.first_name || ''} ${p.last_name || ''}`.trim() || 'This patient'} is marked as a no-show, so they cannot ${doing}. `
      + 'If they have arrived after all, use “They came after all” on the Arrivals screen first.');
  }
}

// Why this patient cannot be a no-show, or null if they can. Only someone who
// signed up online and has shown no sign of being here: a desk registration was
// physically present by definition, and anyone the desk confirmed or the vitals
// station saw obviously came.
function noShowBlocker(p, tr) {
  if (!p) return 'the patient was not found';
  if (p.status === NO_SHOW) return 'they are already marked as a no-show';
  const demo = safeJson(p.demographics, {}) || {};
  if (!demo.preregistered) return 'they registered at the desk, so they were here';
  if (p.status !== 'checked_in') return 'they have already been seen at a station';
  if (p.arrived_at) return 'the front desk has already confirmed they are here';
  if (tr && (tr.bp_systolic != null || tr.bp_diastolic != null || tr.heart_rate != null)) return 'their vitals have been taken';
  return null;
}

// What the renderer is told. The front desk does not hold patients:get, so
// these channels hand back the outcome, never the chart.
const noShowResult = (id) => {
  const p = db.prepare('SELECT id, status FROM patients WHERE id = ?').get(id);
  return p ? { id: p.id, status: p.status } : null;
};

function markNoShow(actor, patientId) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(patientId);
  const tr = p ? db.prepare('SELECT bp_systolic, bp_diastolic, heart_rate FROM triage WHERE patient_id = ?').get(patientId) : null;
  const why = noShowBlocker(p, tr);
  const name = p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() : '';
  if (why) throw new Error(`${name || 'This patient'} cannot be marked as a no-show — ${why}.`);
  const demo = safeJson(p.demographics, {}) || {};
  demo.no_show_at = now();
  demo.no_show_by_name = (actor && actor.full_name) || null;
  db.prepare('UPDATE patients SET status = ?, demographics = ?, updated_at = ? WHERE id = ?')
    .run(NO_SHOW, JSON.stringify(demo), now(), patientId);
  audit(actor, 'no_show', 'patient', patientId, name);
  return noShowResult(patientId);
}

// They came after all. Straight back to waiting at the desk, exactly where they
// were before, with the stamp removed so nothing reads as a no-show.
function undoNoShow(actor, patientId) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  if (p.status !== NO_SHOW) throw new Error('This patient is not marked as a no-show.');
  const demo = safeJson(p.demographics, {}) || {};
  delete demo.no_show_at;
  delete demo.no_show_by_name;
  db.prepare("UPDATE patients SET status = 'checked_in', demographics = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(demo), now(), patientId);
  audit(actor, 'no_show_undo', 'patient', patientId, `${p.first_name || ''} ${p.last_name || ''}`.trim());
  return noShowResult(patientId);
}

// Everyone in this clinic who signed up online and has shown no sign of coming.
function noShowCandidates(eventId) {
  const evId = Number(eventId || getSetting('active_event_id'));
  return db.prepare(
    `SELECT p.* , t.bp_systolic, t.bp_diastolic, t.heart_rate
       FROM patients p LEFT JOIN triage t ON t.patient_id = p.id
      WHERE p.event_id = ? AND p.status = 'checked_in' AND p.arrived_at IS NULL`
  ).all(evId).filter((p) => !noShowBlocker(p, p));
}

// The end-of-clinic sweep: mark every remaining pre-registration as a no-show
// in one go. One transaction, so it is all or nothing.
function markNoShows(actor, eventId) {
  const list = noShowCandidates(eventId);
  const tx = db.transaction(() => { list.forEach((p) => markNoShow(actor, p.id)); });
  tx();
  return { marked: list.length };
}

function confirmArrival(actor, patientId, opts = {}) {
  refuseNoShow(patientId, 'be confirmed as here');
  const r = arrivalReadiness(patientId);
  const route = ['dentist', 'hygienist'].includes(opts.route) ? opts.route : r.route;
  if (!r.general_signed) throw new Error('The general consent has not been signed yet. Have the patient sign it before sending them through.');
  if (!r.surgery_signed) throw new Error('This patient is here for an extraction, so the Oral Surgery consent must be signed too.');
  if (!route) throw new Error('Choose which station this patient goes to: dentist or hygienist.');
  const tr = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  if (!tr) db.prepare("INSERT INTO triage (patient_id, status, route) VALUES (?, 'waiting', ?)").run(patientId, route);
  else db.prepare('UPDATE triage SET route = ? WHERE patient_id = ?').run(route, patientId);
  // Presence only — they still go to vitals next. This does NOT skip a station.
  db.prepare('UPDATE patients SET arrived_at = ?, arrived_by_name = ?, updated_at = ? WHERE id = ?')
    .run(now(), (actor && actor.full_name) || null, now(), patientId);
  audit(actor, 'arrive', 'patient', patientId, route);
  return getPatient(patientId);
}

// A consent completed chairside for an EXISTING patient — e.g. the dentist has the
// patient sign the oral-surgery consent at the chair (capturing the tooth numbers
// at the same time), or captures a general consent the intake missed.
function addPatientConsent(actor, patientId, consent) {
  const p = db.prepare('SELECT id FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  const c = consent || {};
  if (c.type !== 'general' && c.type !== 'oral_surgery') throw new Error('Unknown consent type.');
  const teeth = c.tooth_numbers != null && String(c.tooth_numbers).trim() ? String(c.tooth_numbers).trim() : null;
  db.prepare(
    `INSERT INTO consents (patient_id, type, version, language, signer_name, relationship, signature_png, signed_at, tooth_numbers, amended_by, amended_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    patientId, c.type, c.version || `${c.type}-${c.language || 'en'}-chairside-v1`, c.language || 'en',
    c.signer_name || '', c.relationship || '', c.signature_png || '', c.signed_at || now(),
    teeth, teeth ? (actor ? actor.full_name : null) : null, teeth ? now() : null
  );
  audit(actor, 'consent_add', 'patient', patientId, c.type + (teeth ? ' · teeth ' + teeth : ''));
  return getPatient(patientId);
}

// Doctor adds tooth number(s) to an oral-surgery consent AFTER the patient signed.
function updateConsentTeeth(actor, consentId, toothNumbers) {
  const c = db.prepare("SELECT * FROM consents WHERE id = ? AND type = 'oral_surgery'").get(consentId);
  if (!c) throw new Error('Oral surgery consent not found.');
  db.prepare('UPDATE consents SET tooth_numbers=?, amended_by=?, amended_at=? WHERE id=?')
    .run(String(toothNumbers || '').trim(), actor ? actor.full_name : null, now(), consentId);
  audit(actor, 'consent_teeth', 'patient', c.patient_id, String(toothNumbers || ''));
  return getPatient(c.patient_id);
}

// Checkout staff dismiss a patient — only after the provider has signed off.
function dismissPatient(actor, id) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  refuseNoShow(id, 'be checked out');
  // v1.2.1: patients move through the stations freely — check-out no longer
  // requires the provider to have signed off and LOCKED the record. We only
  // guard the obvious cases so nobody is dismissed before they've been seen.
  if (p.status === 'dismissed') throw new Error('Patient is already checked out.');
  if (p.status === 'checked_in') throw new Error('Patient still needs vitals from the EMT/nurse before check-out.');
  db.prepare("UPDATE patients SET status='dismissed', dismissed_by=?, dismissed_at=?, updated_at=? WHERE id=?")
    .run(actor ? actor.id : null, now(), now(), id);
  audit(actor, 'dismiss', 'patient', id, `${p.first_name} ${p.last_name}`.trim());
  return getPatient(id);
}

// v1.4.0: admin management override — move a patient to any stage regardless of
// the normal flow (send back to vitals, re-route, re-open a finished record so it
// can be edited again, or check them out). Admin-only via the IPC role matrix.
// Where an admin can move a patient, forwards or back. 'checkin' and 'emt' walk
// the patient BACK up the flow; the rest move them on.
const MOVE_TARGETS = ['checkin', 'emt', 'dentist', 'hygienist', 'reopen', 'dismiss'];
function adminMovePatient(actor, id, target) {
  if (!MOVE_TARGETS.includes(target)) throw new Error('Unknown move target.');
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  // Back to check-in IS the undo, so it is allowed — and clears the stamp
  // below. Every other move would carry a no-show onward as if they came.
  if (target !== 'checkin') refuseNoShow(id, 'be moved there');
  // Moving TO a treatment chair still obeys the vitals gate, so an override
  // can't quietly walk a patient past the vitals station.
  if (target === 'dentist' || target === 'hygienist') return routePatient(actor, id, target);
  if (target === 'checkin') {
    // All the way back to the front desk: they are no longer confirmed present,
    // no longer signed off by the EMT, and no longer assigned onward. Recorded
    // vitals are kept — they are clinical facts, not workflow state — so the
    // patient reappears in the arrivals list and the vitals queue.
    db.prepare(`UPDATE patients SET status='checked_in', arrived_at=NULL, arrived_by_name=NULL,
                  dismissed_by=NULL, dismissed_by_name=NULL, dismissed_at=NULL, updated_at=? WHERE id=?`).run(now(), id);
    if (p.status === NO_SHOW) {
      const demo = safeJson(p.demographics, {}) || {};
      delete demo.no_show_at; delete demo.no_show_by_name;
      db.prepare('UPDATE patients SET demographics = ? WHERE id = ?').run(JSON.stringify(demo), id);
    }
    db.prepare(`UPDATE triage SET route=NULL, routed_by=NULL, routed_at=NULL, emt_signed_off=0,
                  status='waiting' WHERE patient_id=?`).run(id);
    db.prepare('UPDATE treatments SET locked=0 WHERE patient_id=?').run(id);
  } else if (target === 'emt') {
    // Back to the vitals queue: undo the EMT sign-off that sent them onward, so
    // they are genuinely waiting to be seen again rather than sitting in a
    // treatment queue with a 'checked_in' label.
    db.prepare(`UPDATE patients SET status='checked_in', dismissed_by=NULL, dismissed_by_name=NULL,
                  dismissed_at=NULL, updated_at=? WHERE id=?`).run(now(), id);
    db.prepare(`UPDATE triage SET routed_at=NULL, emt_signed_off=0,
                  status='waiting' WHERE patient_id=?`).run(id);
    db.prepare('UPDATE treatments SET locked=0 WHERE patient_id=?').run(id);
  } else if (target === 'reopen') {
    // Bring a completed OR dismissed patient back into treatment and unlock the
    // record so it can be edited again (clears any dismissal).
    db.prepare("UPDATE patients SET status='in_treatment', dismissed_by=NULL, dismissed_by_name=NULL, dismissed_at=NULL, updated_at=? WHERE id=?").run(now(), id);
    db.prepare('UPDATE treatments SET locked=0 WHERE patient_id=?').run(id);
    db.prepare("UPDATE triage SET status='in_treatment' WHERE patient_id=? AND status='completed'").run(id);
  } else if (target === 'dismiss') {
    // Admin override: check a patient out from any stage.
    db.prepare("UPDATE patients SET status='dismissed', dismissed_by=?, dismissed_at=?, updated_at=? WHERE id=?").run(actor ? actor.id : null, now(), now(), id);
  }
  audit(actor, 'admin_move', 'patient', id, target);
  return getPatient(id);
}

// Per-patient action log (who did what, when) — for the accountability views.
function patientAudit(id) {
  return db.prepare(
    "SELECT user_name, action, entity, detail, created_at FROM audit_log WHERE entity = 'patient' AND entity_id = ? ORDER BY id DESC LIMIT 100"
  ).all(id);
}

// USB import: upsert a portable patient record (match by id, else name+dob+event).
function importPatientFromPortable(actor, portable) {
  if (!portable || !portable.first_name) throw new Error('Invalid patient file.');
  const evId = Number(getSetting('active_event_id'));
  // Match on UID, never on the exporting laptop's row id. Row ids are local
  // counters: patient #6 on the carrying laptop is a different person from
  // patient #6 here, so trusting it overwrote an unrelated patient's name, date
  // of birth and history with the incoming one's.
  let existing = portable.uid ? db.prepare('SELECT * FROM patients WHERE uid = ?').get(portable.uid) : null;
  // Match WITHIN THIS CLINIC only. The name+dob fallback searched every event
  // ever run, so loading a returning patient off a USB stick overwrote the
  // record from their LAST clinic and never put them in today's queue — the
  // visit carried over instead of starting. (evId was already worked out here
  // and simply never used.)
  if (existing && evId && existing.event_id !== evId) existing = null;
  if (!existing) {
    existing = db.prepare(
      `SELECT * FROM patients WHERE event_id = ? AND lower(first_name)=lower(?) AND lower(last_name)=lower(?)
         AND (dob = ? OR ? IS NULL) ORDER BY created_at DESC`
    ).get(evId, portable.first_name, portable.last_name, portable.dob, portable.dob);
  }
  let pid;
  if (existing) {
    pid = existing.id;
    // A chart coming back from a check-out USB means the patient was seen. If
    // this laptop had marked them a no-show, that was wrong — and leaving it
    // would make the triage and treatment below refuse, silently dropping the
    // whole chart (the USB upload skips a file that throws).
    if (existing.status === NO_SHOW) undoNoShow(actor, pid);
    updatePatient(actor, pid, {
      language: portable.language, first_name: portable.first_name, last_name: portable.last_name,
      dob: portable.dob, gender: portable.gender, phone: portable.phone, email: portable.email,
      demographics: portable.demographics, medical_history: portable.medical_history, dental_history: portable.dental_history,
    });
  } else {
    // createPatient already files portable.consents; adding them again here gave
    // every USB-imported patient a duplicate of each consent.
    const created = createPatient(actor, portable);
    pid = created.id;
  }
  // A consent signed on the carrying laptop (the chairside oral-surgery consent
  // with its signature and tooth numbers) used to be discarded entirely on the
  // merge branch, because updatePatient never touches the consents table. Merge
  // by type so a signature can arrive but never be silently replaced by a blank.
  for (const c of (portable.consents || [])) {
    if (!c || !c.type) continue;
    const have = db.prepare('SELECT id, signature_png FROM consents WHERE patient_id = ? AND type = ?').get(pid, c.type);
    if (!have) { addConsent(pid, c); continue; }
    const incomingSigned = !!String(c.signature_png || '').trim();
    const haveSigned = !!String(have.signature_png || '').trim();
    if (incomingSigned && !haveSigned) {
      db.prepare('UPDATE consents SET signer_name=?, relationship=?, signature_png=?, signed_at=?, tooth_numbers=?, updated_at=?, synced_rev=NULL, content_rev=NULL WHERE id=?')
        .run(c.signer_name || null, c.relationship || null, c.signature_png,
          c.signed_at || now(), c.tooth_numbers || null, now(), have.id);
    }
  }
  // Triage, treatment, vitals, x-rays from the portable file.
  if (portable.triage) saveTriage(actor, pid, portable.triage);
  if (portable.treatment) {
    // Preserve the treatment's completion state on import: a locked record stays
    // locked, a completed-but-unlocked record stays completed (v1.2.1 "Mark visit
    // complete"), and only a genuinely in-progress record imports as such —
    // otherwise USB checkout silently reverted completed visits to in_treatment.
    const t = portable.treatment;
    const mode = t.locked ? 'lock' : (t.completed_at ? 'complete' : false);
    saveTreatment(actor, pid, t, mode);
  }
  (portable.xrays || []).forEach((x) => { if (x.image_png) db.prepare('INSERT INTO xrays (patient_id, station, image_png, note, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(pid, x.station || null, x.image_png, x.note || null, x.created_at || now(), now()); });
  recountXrays(pid);
  audit(actor, 'usb_import', 'patient', pid, `${portable.first_name} ${portable.last_name}`.trim());
  return getPatient(pid);
}

// eventId: a numeric id, or 'all' to span every event, or omitted = active event.
function listPatients({ eventId, search } = {}) {
  const allEvents = eventId === 'all';
  const evId = allEvents ? null : (eventId || Number(getSetting('active_event_id')));
  let sql = 'SELECT p.*, e.name AS event_name FROM patients p JOIN events e ON e.id = p.event_id';
  const args = [];
  const where = [];
  if (!allEvents) { where.push('p.event_id = ?'); args.push(evId); }
  if (search) {
    where.push('(lower(p.first_name) LIKE ? OR lower(p.last_name) LIKE ? OR p.phone LIKE ? OR p.dob LIKE ?)');
    const s = `%${String(search).toLowerCase()}%`;
    args.push(s, s, `%${search}%`, `%${search}%`);
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY p.created_at DESC';
  return db.prepare(sql).all(...args).map((p) => {
    const pt = rowToPatient(p);
    const tr = db.prepare('SELECT status, complaint, flags, assigned_to, route, bp_systolic, bp_diastolic, heart_rate, blood_thinner, emt_signed_off, vitals_at, routed_at, triaged_at, triaged_by_name, station_notes FROM triage WHERE patient_id = ?').get(p.id);
    return {
      id: pt.id,
      first_name: pt.first_name,
      last_name: pt.last_name,
      dob: pt.dob,
      age: pt.age,
      gender: pt.gender,
      language: pt.language,
      status: pt.status,
      created_at: pt.created_at,
      event_id: p.event_id,
      event_name: p.event_name,
      email: pt.email || (pt.demographics && pt.demographics.email) || null,
      phone: pt.phone || null,
      triage_status: tr ? tr.status : null,
      complaint: tr ? tr.complaint : null,
      flags: tr ? safeJson(tr.flags, []) : [],
      assigned_to: tr ? tr.assigned_to : null,
      route: tr ? tr.route : null,
      // Who triaged, and when — so a queue can show which patients still need
      // the triage dentist without opening each one.
      triaged_at: tr ? tr.triaged_at : null,
      triaged_by_name: tr ? (tr.triaged_by_name || null) : null,
      // How many handover notes the front desk and the vitals station left, so
      // the clinician's queue can flag them without opening every chart.
      station_note_count: tr ? ((safeJson(tr.station_notes, []) || []).length) : 0,
      has_vitals: !!(tr && (tr.bp_systolic != null || tr.heart_rate != null)),
      preregistered: !!(pt.demographics && pt.demographics.preregistered),
      // v1.5.24: front-desk arrival state — confirmed present, and whether the
      // consents this visit needs are actually signed.
      arrived_at: p.arrived_at || null,
      visit_type: (pt.dental_history && pt.dental_history.visit_type) || null,
      // Which consents are outstanding, not just whether any are — the front
      // desk has to know WHICH one to take, and a returning patient arrives
      // with none of them (consent is per visit).
      ...(() => {
        try {
          const r = arrivalReadiness(p.id);
          return {
            consents_ok: r.general_signed && r.surgery_signed,
            general_signed: r.general_signed,
            needs_surgery_consent: r.needs_surgery_consent,
            surgery_signed: r.surgery_signed,
          };
        } catch { return { consents_ok: false, general_signed: false, needs_surgery_consent: false, surgery_signed: true }; }
      })(),
      // Stage timestamps for the live board's "total time" + "time at stage" tags.
      vitals_at: tr ? tr.vitals_at : null,
      routed_at: tr ? tr.routed_at : null,
      dismissed_at: pt.dismissed_at || null,
      emt_signed_off: !!(tr && tr.emt_signed_off),
      blood_thinner: tr ? tr.blood_thinner : null,
      // Reconciled thinner signal so the QUEUES can't understate the risk: true if
      // the EMT confirmed it, OR a thinner is in the med list, OR the patient
      // self-reported the condition at check-in. Queue pills read this.
      on_thinner: (tr && tr.blood_thinner === 'yes') || detectsBloodThinner(pt.medical_history),
    };
  });
}

// Backend mirror of the renderer's blood-thinner detection (medFlags.js), used so
// listPatients can expose a reconciled on_thinner to the queue views (which don't
// carry the full medical history). Keep this list in sync with medFlags.js.
const BLOOD_THINNER_MEDS = [
  'eliquis', 'apixaban', 'warfarin', 'coumadin', 'xarelto', 'rivaroxaban', 'plavix', 'clopidogrel',
  'pradaxa', 'dabigatran', 'aspirin', 'asa', 'heparin', 'lovenox', 'enoxaparin', 'brilinta',
  'ticagrelor', 'effient', 'prasugrel', 'savaysa', 'edoxaban', 'aggrenox', 'pletal', 'cilostazol',
];
function detectsBloodThinner(mh) {
  const m = mh || {};
  const medHit = ((m.medications) || []).some((x) => {
    const n = (x && x.name ? x.name : '').toLowerCase();
    return n && BLOOD_THINNER_MEDS.some((b) => n.split(/[^a-z]+/).includes(b) || n.includes(b));
  });
  const condHit = ((m.conditions) || []).some((k) => k === 'blood_thinners' || k === 'bleeding');
  return medHit || condHit;
}

// Returning-patient lookup across ALL events.
function searchAllPatients(term) {
  const s = `%${String(term || '').toLowerCase()}%`;
  return db.prepare(
    `SELECT p.*, e.name AS event_name FROM patients p
     JOIN events e ON e.id = p.event_id
     WHERE lower(p.first_name) LIKE ? OR lower(p.last_name) LIKE ? OR p.phone LIKE ? OR p.dob LIKE ?
     ORDER BY p.created_at DESC LIMIT 50`
  ).all(s, s, `%${term}%`, `%${term}%`).map((p) => ({
    id: p.id,
    first_name: p.first_name,
    last_name: p.last_name,
    dob: p.dob,
    age: ageFromDob(p.dob),
    phone: p.phone,
    event_name: p.event_name,
    created_at: p.created_at,
  }));
}

/* ------------------------------------------------------------------ */
/*  Triage                                                             */
/* ------------------------------------------------------------------ */

// Save triage findings.
//
// KEY-PRESENCE DRIVEN, like saveVitals above and for exactly the same reason.
// This used to UPDATE every column unconditionally and stamp triaged_by /
// triaged_at on every call. That was harmless while the dentist screen was the
// only writer, but the clinic now runs a TRIAGE dentist who records findings
// and a separate TREATMENT dentist who picks the patient up — and the treating
// dentist's save silently overwrote the triage dentist's complaint, teeth,
// per-tooth notes and notes, then signed its own name to them. There is one
// triage row per patient and no history, so an overwritten finding was gone.
//
// A key that is not present is not in the statement at all.
//
// Attribution is written ONLY when opts.attribute is true — never inferred from
// which keys arrived. Inference is what produced the bug; a smarter guess would
// only produce a subtler one. `attribute` is a separate argument rather than a
// field on `data` so that a future caller spreading an existing row
// (`{ ...p.triage, notes }`) cannot smuggle it back in.
function saveTriage(actor, patientId, data, opts) {
  refuseNoShow(patientId, 'be triaged');
  const existing = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  const d = data || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(d, k);
  const attribute = !!(opts && opts.attribute);

  // column -> value, for the keys actually supplied
  const COLS = [
    ['complaint', () => d.complaint || null],
    ['flags', () => JSON.stringify(d.flags || [])],
    ['checklist', () => JSON.stringify(d.checklist || {})],
    ['teeth', () => JSON.stringify(d.teeth || [])],
    ['teeth_notes', () => JSON.stringify(d.teeth_notes || {})],
    ['notes', () => d.notes || null],
    ['xray_count', () => d.xray_count || 0],
    ['xray_station', () => d.xray_station || null],
    ['assigned_to', () => d.assigned_to || null],
    ['status', () => d.status || 'ready'],
    ['triage_signature', () => d.triage_signature || null],
    ['triage_signer_name', () => d.triage_signer_name || null],
  ];

  if (existing) {
    const sets = [];
    const vals = [];
    for (const [col, get] of COLS) {
      if (!has(col)) continue;
      sets.push(col + '=?');
      vals.push(get());
    }
    // Who made these findings, and when. Written only on an explicit sign-off,
    // so a later save by anyone else leaves the attribution alone. The NAME is
    // written directly rather than resolved later, so it survives the account
    // being removed when the clinic ends — the same reason addTreatmentNote
    // stamps by_name.
    if (attribute) {
      sets.push('triaged_by=?', 'triaged_at=?', 'triaged_by_name=?');
      vals.push(actor ? actor.id : null, now(), actor ? actor.full_name : null);
    }
    if (sets.length) {
      vals.push(patientId);
      db.prepare(`UPDATE triage SET ${sets.join(', ')} WHERE patient_id=?`).run(...vals);
    }
  } else {
    // A brand-new row has nothing to preserve, so every column is written; the
    // defaults below match what the old unconditional UPDATE produced.
    db.prepare(
      `INSERT INTO triage (patient_id, complaint, flags, checklist, teeth, teeth_notes, notes,
          xray_count, xray_station, assigned_to, status, triage_signature, triage_signer_name,
          triaged_by, triaged_at, triaged_by_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      patientId, d.complaint || null, JSON.stringify(d.flags || []),
      JSON.stringify(d.checklist || {}), JSON.stringify(d.teeth || []), JSON.stringify(d.teeth_notes || {}), d.notes || null,
      d.xray_count || 0, d.xray_station || null, d.assigned_to || null,
      d.status || 'ready', d.triage_signature || null, d.triage_signer_name || null,
      attribute && actor ? actor.id : null,
      attribute ? now() : null,
      attribute && actor ? actor.full_name : null
    );
  }
  if (d.status === 'ready') {
    db.prepare('UPDATE patients SET status = ?, updated_at = ? WHERE id = ?').run('triaged', now(), patientId);
  }
  audit(actor, 'triage', 'patient', patientId, (attribute ? 'findings · ' : '') + (d.status || 'saved'));
  return getPatient(patientId);
}

/* ------------------------------------------------------------------ */
/*  Treatment                                                          */
/* ------------------------------------------------------------------ */

// v1.10.0: add a note to a visit that is already finished.
//
// A clinician remembers something, or needs to correct the picture, after the
// patient has been marked complete and often after they have walked out. Until
// now there was nothing to do: a completed record could still be edited but the
// patient had vanished from the clinician's queue, and a LOCKED one refused
// every change outright.
//
// An addendum is APPEND-ONLY and works even on a locked record. That is
// deliberate: a signed clinical note records what was done at the time, and
// rewriting it later destroys the account it exists to give. The new thought is
// added beside it, stamped with who wrote it and when, exactly as a paper chart
// would take one.
function addTreatmentNote(actor, patientId, note) {
  const text = String(note == null ? '' : note).trim();
  if (!text) throw new Error('Write the note before adding it.');
  const existing = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(patientId);
  if (!existing) throw new Error('This patient has no treatment record to add a note to.');
  const list = safeJson(existing.addenda, []) || [];
  list.push({
    note: text.slice(0, 4000),
    by: actor ? actor.id : null,
    by_name: actor ? actor.full_name : null,
    at: now(),
  });
  db.prepare('UPDATE treatments SET addenda = ? WHERE patient_id = ?').run(JSON.stringify(list), patientId);
  audit(actor, 'treatment_note', 'patient', patientId, text.slice(0, 120));
  return getPatient(patientId);
}

// Re-open a finished visit for editing: unlock the record and put the patient
// back in the clinician's queue. This is the "reverse it" half — for when the
// note is wrong rather than merely incomplete. The correction is visible in the
// audit log, and anything already written stays until the clinician changes it.
function reopenTreatment(actor, patientId) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  const existing = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(patientId);
  if (!existing) throw new Error('This patient has no treatment record to re-open.');
  db.prepare('UPDATE treatments SET locked = 0 WHERE patient_id = ?').run(patientId);
  // Back into treatment so the clinician can find them again. A patient who had
  // already been checked out is un-dismissed, which is the only way to correct
  // a record after they have left.
  db.prepare("UPDATE patients SET status='in_treatment', dismissed_by=NULL, dismissed_by_name=NULL, dismissed_at=NULL, updated_at=? WHERE id=?")
    .run(now(), patientId);
  db.prepare("UPDATE triage SET status='in_treatment' WHERE patient_id = ? AND status='completed'").run(patientId);
  audit(actor, 'treatment_reopen', 'patient', patientId, null);
  return getPatient(patientId);
}

function saveTreatment(actor, patientId, data, finalize) {
  refuseNoShow(patientId, 'have treatment recorded');
  const existing = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(patientId);
  if (existing && existing.locked) throw new Error('This record is locked and signed off.');
  const d = data || {};
  // v1.2.1: decouple "complete" from "lock". Patients move through the stations
  // without being forced to sign off and lock a record. finalize can be:
  //   falsy      -> save progress (status in_treatment), record stays editable
  //   'complete' -> mark the visit done (status completed) but NOT locked/editable
  //   'lock'/true-> mark done AND lock the record read-only (optional sign-off)
  const lock = finalize === true || finalize === 'lock';
  const complete = lock || finalize === 'complete';
  if (existing) {
    db.prepare(
      `UPDATE treatments SET fillings=?, extractions=?, cleaning=?, anesthetic=?,
         other_procedures=?, clinical_notes=?, provider_name=?, provider_signature=?,
         locked=?, completed_by=?, completed_at=?
       WHERE patient_id=?`
    ).run(
      JSON.stringify(d.fillings || []),
      JSON.stringify(d.extractions || []),
      JSON.stringify(d.cleaning || {}),
      JSON.stringify(d.anesthetic || []),
      d.other_procedures || null,
      d.clinical_notes || null,
      d.provider_name || null,
      d.provider_signature || null,
      lock ? 1 : 0,
      complete ? (actor ? actor.id : null) : null,
      complete ? now() : null,
      patientId
    );
  } else {
    db.prepare(
      `INSERT INTO treatments (patient_id, fillings, extractions, cleaning, anesthetic,
          other_procedures, clinical_notes, provider_name, provider_signature, locked, completed_by, completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      patientId, JSON.stringify(d.fillings || []), JSON.stringify(d.extractions || []),
      JSON.stringify(d.cleaning || {}), JSON.stringify(d.anesthetic || []),
      d.other_procedures || null, d.clinical_notes || null, d.provider_name || null,
      d.provider_signature || null, lock ? 1 : 0,
      complete ? (actor ? actor.id : null) : null, complete ? now() : null
    );
  }
  if (complete) {
    db.prepare('UPDATE patients SET status = ?, updated_at = ? WHERE id = ?').run('completed', now(), patientId);
    db.prepare("UPDATE triage SET status = 'completed' WHERE patient_id = ?").run(patientId);
  } else {
    db.prepare('UPDATE patients SET status = ?, updated_at = ? WHERE id = ?').run('in_treatment', now(), patientId);
    db.prepare("UPDATE triage SET status = 'in_treatment' WHERE patient_id = ? AND status != 'completed'").run(patientId);
  }
  audit(actor, lock ? 'sign_off' : complete ? 'complete' : 'treatment', 'patient', patientId, null);
  return getPatient(patientId);
}

/* ------------------------------------------------------------------ */
/*  X-rays                                                             */
/* ------------------------------------------------------------------ */

// A signed-off chart refuses new films, retagged films and deletions.
//
// Until v1.11.0 this was enforced only by hiding the buttons: `locked` greyed
// the x-ray panel out in provider.js but `xray:add` accepted the row anyway, so
// anything that reached the channel another way — the import folder, a second
// window, a stale screen left open from before the sign-off — wrote into a
// record that prints "signed off" at the bottom. saveTreatment has refused this
// since v1.0 (see its guard); the images were simply never given the same rule.
//
// "Re-open to correct" (reopenTreatment) clears `locked`, so the honest path to
// a late x-ray on a signed chart is one click and is still open.
function assertChartUnlocked(patientId, verb) {
  const tx = db.prepare('SELECT locked FROM treatments WHERE patient_id = ?').get(patientId);
  if (tx && tx.locked) {
    throw new Error(`This record is locked and signed off. Re-open it to ${verb || 'change it'}.`);
  }
}

function recountXrays(patientId) {
  const cnt = db.prepare('SELECT COUNT(*) AS n FROM xrays WHERE patient_id = ?').get(patientId).n;
  db.prepare('UPDATE triage SET xray_count = ? WHERE patient_id = ?').run(cnt, patientId);
  return cnt;
}

// The clinic cloud stores each synced row as one database row, and it cannot
// store one much over 2MB. An image over this size never reaches another
// laptop — and until v1.13.0 it also made every upload from its own laptop
// fail, every four seconds, for the rest of the clinic. The dentist screen
// shrinks anything this large before saving; this is the backstop.
const XRAY_MAX_CHARS = 1800 * 1024;
// The cloud's row limit is ~2,000,000 bytes for the whole row, image included.
const XRAY_SYNC_MAX_CHARS = 1950000;

function addXray(actor, patientId, { station, image_png, note, tooth }) {
  assertChartUnlocked(patientId, 'add an x-ray');
  const size = String(image_png || '').length;
  if (size > XRAY_MAX_CHARS) {
    throw new Error(`This image is too large to share between laptops (${(size / 1048576).toFixed(1)}MB). `
      + 'Export it from the x-ray software as a JPEG, or at a smaller size, and add it again.');
  }
  const info = db.prepare(
    `INSERT INTO xrays (patient_id, station, image_png, note, tooth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`
  ).run(patientId, station || null, image_png, note || null, tooth != null && String(tooth).trim() ? String(tooth).trim() : null, now(), now());
  recountXrays(patientId);
  audit(actor, 'xray', 'patient', patientId, [station ? `station ${station}` : 'uploaded', tooth ? `tooth ${tooth}` : null].filter(Boolean).join(' · '));
  return { id: info.lastInsertRowid, count: recountXrays(patientId) };
}

// Assign / change the tooth an x-ray belongs to (dentist, chairside).
function updateXrayTooth(actor, id, tooth) {
  const row = db.prepare('SELECT patient_id FROM xrays WHERE id = ?').get(id);
  if (!row) throw new Error('X-ray not found.');
  assertChartUnlocked(row.patient_id, 'change which tooth an x-ray belongs to');
  const t = tooth != null && String(tooth).trim() ? String(tooth).trim() : null;
  db.prepare('UPDATE xrays SET tooth = ?, updated_at = ? WHERE id = ?').run(t, now(), id);
  audit(actor, 'xray_tooth', 'patient', row.patient_id, `#${id} → ${t || '—'}`);
  return { id, tooth: t };
}

function getXray(id) {
  return db.prepare('SELECT * FROM xrays WHERE id = ?').get(id);
}

// Full x-ray list WITH image data — used by the provider gallery.
function listXrays(patientId) {
  return db.prepare(
    'SELECT id, patient_id, station, note, tooth, image_png, created_at FROM xrays WHERE patient_id = ? ORDER BY id'
  ).all(patientId);
}

function deleteXray(actor, id) {
  ensureUids();
  {
    // Before the tombstone, not after: a tombstone is broadcast to every laptop
    // and cannot be taken back, so a refused delete must not leave one behind.
    const own = db.prepare('SELECT patient_id FROM xrays WHERE id = ?').get(id);
    if (own) assertChartUnlocked(own.patient_id, 'delete an x-ray');
  }
  // An x-ray is a full sync entity carrying the image itself, so deleting it on
  // one laptop and nowhere else leaves the image on every other station and in
  // the cloud forever.
  {
    const x = db.prepare('SELECT uid, patient_id FROM xrays WHERE id = ?').get(id);
    if (x && x.uid) {
      const pr = db.prepare('SELECT event_id FROM patients WHERE id = ?').get(x.patient_id);
      recordTombstone(x.uid, 'xray', pr && pr.event_id ? uidOf('events', pr.event_id) : null);
    }
  }
  const row = db.prepare('SELECT patient_id FROM xrays WHERE id = ?').get(id);
  if (!row) throw new Error('X-ray not found.');
  db.prepare('DELETE FROM xrays WHERE id = ?').run(id);
  const count = recountXrays(row.patient_id);
  audit(actor, 'xray_delete', 'patient', row.patient_id, `#${id}`);
  return { count };
}

/* ------------------------------------------------------------------ */
/*  Dashboard stats & audit                                           */
/* ------------------------------------------------------------------ */

function dashboardStats() {
  const evId = Number(getSetting('active_event_id'));
  const base = 'SELECT COUNT(*) AS n FROM patients WHERE event_id = ?';
  const count = (extra, ...a) => db.prepare(base + extra).get(evId, ...a).n;
  return {
    // A no-show was never in the clinic; counting them in "today" is the
    // dashboard version of counting them as seen.
    total: count(" AND status != 'no_show'"),
    checked_in: count(" AND status = 'checked_in'"),
    triaged: count(" AND status = 'triaged'"),
    in_treatment: count(" AND status = 'in_treatment'"),
    completed: count(" AND status = 'completed'"),
    // "Waiting for vitals" = checked in, no vitals taken yet. This must be read
    // from the PATIENT's state, not from a triage row: a triage row is created
    // by the in-person check-in, but a patient who PRE-REGISTERED online arrives
    // as a patient row alone, so an inner join to triage counted the walk-ins and
    // silently ignored everyone who pre-registered. Now it matches what the live
    // board's "Checked in" column and the vitals station queue already show
    // (both key on status + whether a BP/pulse has been recorded).
    waiting_triage: db.prepare(
      `SELECT COUNT(*) AS n FROM patients p LEFT JOIN triage t ON t.patient_id = p.id
       WHERE p.event_id = ? AND p.status = 'checked_in'
         AND t.bp_systolic IS NULL AND t.heart_rate IS NULL`
    ).get(evId).n,
  };
}

function listAudit(limit = 200) {
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
}

/* ------------------------------------------------------------------ */
/*  Backup / export                                                    */
/* ------------------------------------------------------------------ */

function backupTo(destPath) {
  // better-sqlite3 online backup -> single consistent .db file
  return db.backup(destPath);
}

/* ---------------- Clinic bundle: export, restore, purge ----------------- */

// A COMPLETE, restorable copy of one clinic event — raw rows, uids and all,
// including the things a spreadsheet cannot hold (consent signatures, x-ray
// images). This is the file that makes it safe to wipe a laptop after a clinic:
// the spreadsheet is for reading, this is for putting the clinic back.
const BUNDLE_FORMAT = 'caring-hands-clinic';
const BUNDLE_VERSION = 1;
function exportClinicBundle(eventId) {
  // uids are normally handed out lazily by the first cloud sync. A clinic that
  // ran entirely offline would otherwise export rows with no uid at all, and
  // nothing could be matched on restore — every re-import would duplicate the
  // whole clinic and every consent and x-ray would be dropped.
  ensureUids();
  const evId = eventId || Number(getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  if (!event) throw new Error('No clinic event to export.');
  const patients = db.prepare('SELECT * FROM patients WHERE event_id = ?').all(evId);
  const ids = patients.map((p) => p.id);
  const kids = (table) => (ids.length
    ? db.prepare(`SELECT * FROM ${table} WHERE patient_id IN (${ids.map(() => '?').join(',')})`).all(...ids)
    : []);
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exported_at: now(),
    event,
    patients,
    triage: kids('triage'),
    treatments: kids('treatments'),
    consents: kids('consents'),
    xrays: kids('xrays'),
  };
}

// Put a clinic back. Matched by uid, so re-importing the same file twice cannot
// duplicate anyone, and importing a clinic that is partly still present merges
// rather than doubling it.
function importClinicBundle(actor, bundle) {
  const b = bundle || {};
  if (b.format !== BUNDLE_FORMAT) throw new Error('That is not a Caring Hands clinic backup file.');
  if (!b.event || !Array.isArray(b.patients)) throw new Error('This backup file is incomplete or damaged.');

  const counts = { patients: 0, updated: 0, consents: 0, xrays: 0 };
  const tx = db.transaction(() => {
    // The event first — everything else hangs off it.
    let ev = b.event.uid ? db.prepare('SELECT * FROM events WHERE uid = ?').get(b.event.uid) : null;
    if (!ev) ev = db.prepare('SELECT * FROM events WHERE name = ? AND created_at = ?').get(b.event.name, b.event.created_at);
    let eventId;
    if (ev) {
      eventId = ev.id;
    } else {
      const info = db.prepare(
        `INSERT INTO events (uid, name, location, start_date, end_date, languages, active, created_at, selected_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(b.event.uid || crypto.randomUUID(), b.event.name, b.event.location || '', b.event.start_date || today(),
        b.event.end_date || '', b.event.languages || 'en,es', 0, b.event.created_at || now(), null);
      eventId = info.lastInsertRowid;
    }

    // Patients, keyed by uid so a repeat import updates instead of duplicating.
    const PCOLS = ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email',
      'demographics', 'medical_history', 'dental_history', 'status', 'created_at', 'updated_at',
      'dismissed_at', 'dismissed_by_name', 'arrived_at', 'arrived_by_name'];
    const idByUid = new Map();
    for (const p of b.patients) {
      const uid = p.uid || crypto.randomUUID();
      const existing = db.prepare('SELECT id FROM patients WHERE uid = ?').get(uid);
      if (existing) {
        db.prepare(`UPDATE patients SET ${PCOLS.map((c) => c + '=?').join(', ')}, event_id=? WHERE id=?`)
          .run(...PCOLS.map((c) => (p[c] === undefined ? null : p[c])), eventId, existing.id);
        idByUid.set(uid, existing.id);
        counts.updated++;
      } else {
        const info = db.prepare(
          `INSERT INTO patients (uid, event_id, ${PCOLS.join(', ')}) VALUES (?, ?, ${PCOLS.map(() => '?').join(', ')})`
        ).run(uid, eventId, ...PCOLS.map((c) => (p[c] === undefined ? null : p[c])));
        idByUid.set(uid, info.lastInsertRowid);
        counts.patients++;
      }
    }

    // Child rows. triage/treatments are one-per-patient, so they upsert on the
    // patient rather than on their own uid.
    const childOf = (row) => {
      const puid = (b.patients.find((p) => p.id === row.patient_id) || {}).uid;
      return puid ? idByUid.get(puid) : null;
    };
    const restoreOnePerPatient = (table, cols) => {
      for (const row of (b[table] || [])) {
        const pid = childOf(row);
        if (!pid) continue;
        const existing = db.prepare(`SELECT id FROM ${table} WHERE patient_id = ?`).get(pid);
        const vals = cols.map((c) => fillColumn(table, c, row[c]));
        if (existing) {
          db.prepare(`UPDATE ${table} SET ${cols.map((c) => c + '=?').join(', ')} WHERE id=?`).run(...vals, existing.id);
        } else {
          db.prepare(`INSERT INTO ${table} (uid, patient_id, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})`)
            .run(row.uid || crypto.randomUUID(), pid, ...vals);
        }
      }
    };
    const restoreMany = (table, cols, counterKey) => {
      for (const row of (b[table] || [])) {
        const pid = childOf(row);
        if (!pid) continue;
        const uid = row.uid || crypto.randomUUID();
        const existing = db.prepare(`SELECT id FROM ${table} WHERE uid = ?`).get(uid);
        const vals = cols.map((c) => fillColumn(table, c, row[c]));
        if (existing) {
          db.prepare(`UPDATE ${table} SET ${cols.map((c) => c + '=?').join(', ')} WHERE id=?`).run(...vals, existing.id);
        } else {
          db.prepare(`INSERT INTO ${table} (uid, patient_id, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})`)
            .run(uid, pid, ...vals);
          if (counterKey) counts[counterKey]++;
        }
      }
    };
    restoreOnePerPatient('triage', SYNC_COLS.triage);
    restoreOnePerPatient('treatments', SYNC_COLS.treatment);
    restoreMany('consents', SYNC_COLS.consent, 'consents');
    restoreMany('xrays', SYNC_COLS.xray, 'xrays');
    return eventId;
  });
  const eventId = tx();
  // A restored record must not be re-deleted by its own tombstone on the next
  // sync — and the cloud copy must be re-published, so clear the sent marker.
  const uids = [];
  // The EVENT first. Restoring a clinic that had been deleted outright rebuilt
  // its patients but left the event's own tombstone standing, so the next sync
  // deleted the whole clinic again — the restore silently undid itself.
  if (b.event && b.event.uid) uids.push(b.event.uid);
  for (const p of (b.patients || [])) if (p.uid) uids.push(p.uid);
  for (const t of ['triage', 'treatments', 'consents', 'xrays']) {
    for (const r of (b[t] || [])) if (r.uid) uids.push(r.uid);
  }
  if (uids.length) {
    const chunk = 400;
    for (let i = 0; i < uids.length; i += chunk) {
      const part = uids.slice(i, i + chunk);
      const deletedAt = new Map(db.prepare(`SELECT uid, updated_at FROM tombstones WHERE uid IN (${part.map(() => '?').join(',')})`).all(...part).map((r) => [r.uid, r.updated_at]));
      db.prepare(`DELETE FROM tombstones WHERE uid IN (${part.map(() => '?').join(',')})`).run(...part);
      // The cloud treats a deletion as sticky, so a restored row has to say
      // explicitly that it is a deliberate revival or it will be refused.
      db.prepare(`INSERT INTO undeletes (uid, created_at, at) VALUES ${part.map(() => '(?,?,?)').join(',')}
                  ON CONFLICT(uid) DO UPDATE SET at = COALESCE(excluded.at, undeletes.at)`).run(...part.flatMap((u) => [u, now(), deletedAt.get(u) || null]));
    }
  }
  audit(actor, 'import', 'event', eventId, `${counts.patients} restored, ${counts.updated} updated`);
  return { ok: true, event_id: eventId, ...counts };
}

// The de-identified figures a finished clinic leaves behind. Everything here is
// a count or a band — there is no row that belongs to a person, so it can sit on
// the server indefinitely without holding patient information.
// The de-identified counting, over whatever rows it is given. Shared by the
// live database and by a rebuild from an exported backup, so a recovered report
// can never disagree with the one the clinic saw on the day.
// THE counting rules. Everything that reports a number — the live Reports tab,
// the totals kept when a clinic is finished, a report rebuilt from a backup —
// goes through these, so a clinic can never be shown two different answers to
// the same question depending on which screen it is read from.
const countFillings = (t) => (t ? safeJson(t.fillings, []).length : 0);
// An extraction row with 'other' ticked and no tooth number is a note, not a
// procedure — the live tab has always excluded those, so the kept totals must too.
const countExtractions = (t) => (t ? safeJson(t.extractions, []).filter((e) => !e.other || e.tooth).length : 0);
// A cleaning counts once per patient, and only if something was actually
// recorded — 'quad_detail' and 'teeth' are notes attached to a cleaning, not
// evidence that one happened.
const didCleaning = (t) => {
  if (!t) return false;
  const cl = safeJson(t.cleaning, {}) || {};
  return Object.entries(cl).some(([k, v]) => v && k !== 'quad_detail' && k !== 'teeth');
};
// Through the clinic and gone: treatment finished, or checked out and left.
const isFinishedStatus = (s) => s === 'completed' || s === 'dismissed';

function summarize(event, patients, treatmentOf, xrayCountOf, triageOf) {
  const bump = (o, k) => { const key = k || 'Not recorded'; o[key] = (o[key] || 0) + 1; };
  const ageBand = (a) => (a == null ? 'Not recorded' : a < 18 ? 'Under 18' : a < 35 ? '18–34' : a < 55 ? '35–54' : '55+');
  // Age AS OF THE VISIT. Using today's date would move boundary-crossers every
  // time a report is rebuilt, so the same clinic would report different bands.
  const ageAtVisit = (p) => {
    if (!p.dob) return null;
    const born = new Date(p.dob), seen = new Date(p.created_at || Date.now());
    if (isNaN(born) || isNaN(seen)) return p.age == null ? null : p.age;
    return Math.floor((seen.getTime() - born.getTime()) / (365.25 * 24 * 3600 * 1000));
  };
  const dayOf = (iso) => (String(iso || '').slice(0, 10) || 'Not recorded');
  const by_gender = {}, by_age = {}, by_language = {}, by_city = {}, by_day = {}, by_status = {};
  const conditions = {}, visit_types = {}, days = {};
  const dayRow = (k) => (days[k] = days[k] || { date: k, seen: 0, completed: 0, fillings: 0, extractions: 0, cleanings: 0, treatments: 0 });
  let extractions = 0, fillings = 0, cleanings = 0, xrays = 0, completed = 0;
  let checked_out = 0, flagged = 0, patients_with_xray = 0;
  let pre_signups = 0, pre_checked_out = 0, onsite_signups = 0, onsite_checked_out = 0;
  let no_shows = 0, pre_no_show = 0;
  let seenCount = 0;
  for (const p of patients) {
    const d = p.demographics || {}, m = p.medical_history || {}, dh = p.dental_history || {};
    // Someone who signed up and never came. They count as a SIGN-UP — that is
    // what the "Sign-ups vs check-outs" card measures, and it is exactly the gap
    // that card could never explain — and as nothing else. Not seen, not in any
    // breakdown of who the clinic saw, not on any day's chart.
    if (p.status === 'no_show') {
      no_shows++;
      bump(by_status, p.status);
      if (d.preregistered) { pre_signups++; pre_no_show++; } else onsite_signups++;
      continue;
    }
    seenCount++;
    bump(by_gender, p.gender); bump(by_age, ageBand(ageAtVisit(p))); bump(by_language, p.language);
    bump(by_city, d.city ? (d.city + (d.state ? ', ' + d.state : '')) : 'Not recorded');
    bump(by_day, dayOf(p.created_at));
    bump(by_status, p.status);
    bump(visit_types, dh.visit_type);
    (m.conditions || []).forEach((c) => bump(conditions, c));
    const finished = isFinishedStatus(p.status);
    if (finished) completed++;
    if (p.status === 'dismissed') checked_out++;
    // Where the patient came from: the online link, or the front desk.
    if (d.preregistered) { pre_signups++; if (p.status === 'dismissed') pre_checked_out++; }
    else { onsite_signups++; if (p.status === 'dismissed') onsite_checked_out++; }
    const tri = triageOf ? triageOf(p) : null;
    if (tri && safeJson(tri.flags, []).length) flagged++;
    const t = treatmentOf(p);
    const f = countFillings(t), x = countExtractions(t), c = didCleaning(t) ? 1 : 0;
    extractions += x; fillings += f; cleanings += c;
    const nx = xrayCountOf(p);
    xrays += nx;
    if (nx) patients_with_xray++;

    const seenDay = dayRow(dayOf(p.created_at));
    seenDay.seen++;
    const txDay = dayRow(dayOf((t && t.completed_at) || p.updated_at || p.created_at));
    txDay.fillings += f; txDay.extractions += x; txDay.cleanings += c;
    txDay.treatments += f + x + c;
    if (finished) txDay.completed++;
  }
  return {
    event_name: event ? event.name : null,
    event_location: event ? event.location : null,
    event_start: event ? event.start_date : null,
    // Not patients.length: a no-show is a row, not a visit.
    patients_seen: seenCount,
    visits_completed: completed,
    checked_out,
    flagged,
    patients_with_xray,
    pre_signups, pre_checked_out, onsite_signups, onsite_checked_out,
    no_shows, pre_no_show,
    extractions, fillings, cleanings, xrays,
    by_gender, by_age, by_language, by_city, by_day, by_status, visit_types,
    conditions,
    days: Object.values(days).filter((d) => d.date !== 'Not recorded').sort((a, b) => (a.date < b.date ? -1 : 1)),
    generated_at: now(),
  };
}

function buildEventSummary(eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  const patients = db.prepare('SELECT * FROM patients WHERE event_id = ?').all(evId).map(rowToPatient);
  return summarize(
    event, patients,
    (p) => db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(p.id),
    (p) => db.prepare('SELECT COUNT(*) AS n FROM xrays WHERE patient_id = ?').get(p.id).n,
    (p) => db.prepare('SELECT flags FROM triage WHERE patient_id = ?').get(p.id),
  );
}

// Add two summaries together. Counters sum, breakdown maps merge key-by-key,
// day rows merge by date. Fields a summary predates are simply absent and count
// as zero, so a report kept by an older version still contributes its totals.
function mergeSummaries(list) {
  const NUM = ['patients_seen', 'visits_completed', 'checked_out', 'flagged', 'patients_with_xray',
    'pre_signups', 'pre_checked_out', 'onsite_signups', 'onsite_checked_out',
    'no_shows', 'pre_no_show',
    'extractions', 'fillings', 'cleanings', 'xrays'];
  const MAPS = ['by_gender', 'by_age', 'by_language', 'by_city', 'by_day', 'by_status', 'visit_types', 'conditions'];
  const out = { generated_at: now() };
  NUM.forEach((k) => { out[k] = 0; });
  MAPS.forEach((k) => { out[k] = {}; });
  const days = {};
  // Totals kept by an older version hold only the headline counts. Coercing
  // their missing fields to 0 is right for the sum, but the page must be able to
  // SAY so — a check-out rate of "0%" that really means "not recorded then" is
  // worse than no figure at all.
  let legacy = 0;
  for (const s of list) {
    if (!s) continue;
    if (s.checked_out === undefined) legacy++;
    NUM.forEach((k) => { out[k] += Number(s[k]) || 0; });
    MAPS.forEach((k) => {
      Object.entries(s[k] || {}).forEach(([kk, v]) => { out[k][kk] = (out[k][kk] || 0) + (Number(v) || 0); });
    });
    (s.days || []).forEach((d) => {
      const row = (days[d.date] = days[d.date] || { date: d.date, seen: 0, completed: 0, fillings: 0, extractions: 0, cleanings: 0, treatments: 0 });
      ['seen', 'completed', 'fillings', 'extractions', 'cleanings', 'treatments'].forEach((k) => { row[k] += Number(d[k]) || 0; });
    });
  }
  out.days = Object.values(days).sort((a, b) => (a.date < b.date ? -1 : 1));
  out.legacy_parts = legacy;
  return out;
}

// The numbers behind the Reports tab, for one event or for all of them.
//
// The bug this exists to kill: the tab computed from the live patient list
// alone, so the moment a clinic was finished or purged — which is exactly when
// its report matters — it contributed ZERO to "All events". Here every event
// with patients is counted from its records, and every event without them
// contributes the de-identified totals kept when its records were removed.
function reportRollup(scope) {
  const all = scope == null || scope === 'all' || scope === '';
  const events = db.prepare('SELECT * FROM events ORDER BY id').all();
  const keptBy = new Map(listEventReports().map((r) => [r.event_id, r]));
  const wanted = all ? events : events.filter((e) => e.id === Number(scope));
  const parts = [], live_events = [], kept_events = [];
  // A report whose EVENT row is gone (the clinic was deleted outright) still
  // counts. Walking events alone would have hidden exactly the figures that the
  // deletion was supposed to leave behind.
  const known = new Set(events.map((e) => e.id));
  for (const [evId, rec] of keptBy) {
    if (known.has(evId)) continue;
    if (!all && Number(scope) !== evId) continue;
    const sm = rec.summary || {};
    parts.push(sm);
    kept_events.push({
      id: evId, name: rec.event_name || sm.event_name || 'Deleted clinic', location: sm.event_location || null,
      finished_at: rec.finished_at, finished_by_name: rec.finished_by_name,
      patients_seen: rec.patients_seen || 0, event_deleted: true,
    });
  }
  for (const ev of wanted) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?').get(ev.id).n;
    const keptRec = keptBy.get(ev.id);
    const keptSeen = keptRec && keptRec.summary ? (Number(keptRec.summary.patients_seen) || 0) : 0;
    // The partial-restore test compares like with like: people on the kept list
    // (seen + no-shows) against people on the live list. Comparing SEEN with
    // seen made marking no-shows look like a partial restore, so the kept,
    // inflated total won and the correction never showed.
    const keptRows = keptSeen + (keptRec && keptRec.summary ? (Number(keptRec.summary.no_shows) || 0) : 0);
    if (n > 0 && keptRows > n) {
      // The clinic has a kept report covering MORE people than are on this
      // computer right now — a partial restore, or someone checked in after the
      // clinic was finished. Counting only the live rows made a six-patient
      // clinic report as one, discarding the correct figure sitting in
      // event_reports. The kept report wins; the live rows are a subset of it.
      parts.push(keptRec.summary || {});
      kept_events.push({
        id: ev.id, name: ev.name, location: ev.location,
        finished_at: keptRec.finished_at, finished_by_name: keptRec.finished_by_name,
        patients_seen: keptRec.patients_seen || 0, partial_live: n,
      });
    } else if (n > 0) {
      // Records are still here: count them, which also refreshes anything a
      // stale kept summary would have got wrong.
      parts.push(buildEventSummary(ev.id));
      live_events.push({ id: ev.id, name: ev.name, location: ev.location });
    } else if (keptBy.has(ev.id)) {
      const rec = keptBy.get(ev.id);
      parts.push(rec.summary || {});
      kept_events.push({
        id: ev.id, name: ev.name || (rec.summary && rec.summary.event_name), location: ev.location,
        finished_at: rec.finished_at, finished_by_name: rec.finished_by_name,
        patients_seen: rec.patients_seen || 0,
      });
    }
  }
  const summary = mergeSummaries(parts);
  const single = !all ? (wanted[0] || null) : null;
  const orphan = !all && !single && kept_events.length === 1 ? kept_events[0] : null;
  if (single) {
    summary.event_name = single.name;
    summary.event_location = single.location;
    summary.event_start = single.start_date;
  } else if (orphan) {
    summary.event_name = orphan.name;
    summary.event_location = orphan.location;
  }
  return {
    scope: all ? 'all' : Number(scope),
    all,
    event: single
      ? { id: single.id, name: single.name, location: single.location }
      : (orphan ? { id: orphan.id, name: orphan.name, location: orphan.location, deleted: true } : null),
    live_events,
    kept_events,
    source: live_events.length && kept_events.length ? 'mixed' : (kept_events.length ? 'kept' : 'live'),
    summary,
  };
}

// Everything one clinic's shareable report needs, in one call.
//
// Two things a coordinator gets from this that no existing output gives them:
// the roster is counted with countFillings / countExtractions / didCleaning —
// THE counting rules above — so the per-patient lines add up to the KPIs on the
// facing page, which the two one-line summarisers in records.js and
// treatmentSummary do not; and it carries `triaged_by_name` and the per-tooth
// triage notes, which are in the database, travel in sync, and today appear on
// no printed output at all.
//
// The roster is empty for a finished clinic — the people are gone and only the
// de-identified totals were kept. rollup.source === 'kept' says so, and the
// document has to print that rather than an empty table.
function clinicReport(eventId) {
  const evId = Number(eventId || getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId) || null;
  const rollup = reportRollup(evId);
  const patients = db.prepare(
    'SELECT * FROM patients WHERE event_id = ? ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE'
  ).all(evId).map(rowToPatient);
  const txOf = db.prepare('SELECT * FROM treatments WHERE patient_id = ?');
  const trOf = db.prepare('SELECT * FROM triage WHERE patient_id = ?');
  const xnOf = db.prepare('SELECT COUNT(*) AS n FROM xrays WHERE patient_id = ?');
  // No-shows are listed on their own, never as rows of zeros in the roster: the
  // roster's columns must total to the KPIs beside it, and "Patients seen" no
  // longer includes anyone who did not come.
  const noShows = patients.filter((p) => p.status === 'no_show').map((p) => ({
    id: p.id, last_name: p.last_name, first_name: p.first_name, phone: p.phone || '',
    preregistered: !!(p.demographics && p.demographics.preregistered),
    no_show_by_name: (p.demographics && p.demographics.no_show_by_name) || '',
  }));
  const roster = patients.filter((p) => p.status !== 'no_show').map((p) => {
    const t = txOf.get(p.id);
    const tr = trOf.get(p.id) || {};
    const d = p.demographics || {};
    return {
      id: p.id,
      last_name: p.last_name,
      first_name: p.first_name,
      age: p.age,
      gender: p.gender || '',
      language: p.language || '',
      city: d.city ? d.city + (d.state ? ', ' + d.state : '') : '',
      status: p.status,
      complaint: tr.complaint || '',
      triaged_by_name: tr.triaged_by_name || '',
      triaged_at: tr.triaged_at || null,
      teeth: safeJson(tr.teeth, []) || [],
      teeth_notes: safeJson(tr.teeth_notes, {}) || {},
      triage_notes: tr.notes || '',
      fillings: countFillings(t),
      extractions: countExtractions(t),
      cleaning: didCleaning(t),
      xrays: xnOf.get(p.id).n,
      provider_name: (t && t.provider_name) || '',
      completed_by_name: (t && t.completed_by_name) || '',
      completed_at: (t && t.completed_at) || null,
      signed: !!(t && t.locked),
    };
  });
  return {
    event: event ? { id: event.id, name: event.name, location: event.location, start_date: event.start_date, end_date: event.end_date } : null,
    rollup,
    roster,
    no_shows: noShows,
    roster_available: roster.length > 0,
    generated_at: now(),
  };
}

// Store (or refresh) an event's kept totals. Called before ANY path that removes
// patients, so the numbers a clinic reports on can never be destroyed by a
// deletion — only the people can.
function captureEventSummary(actor, eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const summary = buildEventSummary(evId);
  const existing = db.prepare('SELECT id, summary, patients_seen FROM event_reports WHERE event_id = ?').get(evId);
  // A kept report is a HIGH-WATER MARK of what the clinic saw, and attendance
  // never goes down. Re-running a capture on a clinic whose records have already
  // been removed counts an empty database and produced a report of zeros —
  // which is exactly what happened when an admin used "Finish clinic" and then
  // the "Delete this clinic's patient data" button on the same clinic. The
  // totals were destroyed and the zeros were pushed to every other laptop.
  //
  // Since v1.13.0 the right invariant is the number of people ON THE LIST — seen
  // plus no-shows — because "seen" may now legitimately go DOWN: marking the
  // sign-ups who never came corrects an inflated figure. Comparing seen with
  // seen kept the inflated one forever.
  const keptSummary = existing ? (safeJson(existing.summary, {}) || {}) : null;
  const keptRows = existing ? (existing.patients_seen || 0) + (Number(keptSummary.no_shows) || 0) : 0;
  if (existing && keptRows > summary.patients_seen + (summary.no_shows || 0)) {
    return safeJson(existing.summary, summary);
  }
  if (existing) {
    db.prepare('UPDATE event_reports SET summary=?, patients_seen=?, finished_at=?, finished_by_name=?, updated_at=?, synced_rev=NULL, content_rev=NULL WHERE id=?')
      .run(JSON.stringify(summary), summary.patients_seen, now(), (actor && actor.full_name) || null, now(), existing.id);
  } else {
    db.prepare(`INSERT INTO event_reports (uid, event_id, summary, patients_seen, finished_at, finished_by_name, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), evId, JSON.stringify(summary), summary.patients_seen, now(),
        (actor && actor.full_name) || null, now(), now());
  }
  return summary;
}

// Rebuild an event's totals from an exported backup, WITHOUT restoring any
// patients. This is the recovery path for a clinic that purged before the
// totals were being captured: the numbers come back, the people do not.
function rebuildSummaryFromBundle(actor, bundle) {
  const b = bundle || {};
  if (b.format !== BUNDLE_FORMAT) throw new Error('That is not a Caring Hands clinic backup file.');
  if (!b.event || !Array.isArray(b.patients)) throw new Error('This backup file is incomplete or damaged.');
  const txBy = new Map((b.treatments || []).map((r) => [r.patient_id, r]));
  const triBy = new Map((b.triage || []).map((r) => [r.patient_id, r]));
  const xrayCount = {};
  (b.xrays || []).forEach((x) => { xrayCount[x.patient_id] = (xrayCount[x.patient_id] || 0) + 1; });
  const patients = b.patients.map((p) => rowToPatient({ ...p }));
  const summary = summarize(b.event, patients, (p) => txBy.get(p.id), (p) => xrayCount[p.id] || 0, (p) => triBy.get(p.id));

  // Attach to the matching local event if there is one; otherwise recreate the
  // event shell (name/date only) so the report has somewhere to live.
  let ev = b.event.uid ? db.prepare('SELECT * FROM events WHERE uid = ?').get(b.event.uid) : null;
  if (!ev) ev = db.prepare('SELECT * FROM events WHERE name = ? AND created_at = ?').get(b.event.name, b.event.created_at);
  let eventId;
  if (ev) eventId = ev.id;
  else {
    eventId = db.prepare(
      `INSERT INTO events (uid, name, location, start_date, end_date, languages, active, created_at, selected_at)
       VALUES (?,?,?,?,?,?,0,?,NULL)`
    ).run(b.event.uid || crypto.randomUUID(), b.event.name, b.event.location || '', b.event.start_date || today(),
      b.event.end_date || '', b.event.languages || 'en,es', b.event.created_at || now()).lastInsertRowid;
  }
  const existing = db.prepare('SELECT id FROM event_reports WHERE event_id = ?').get(eventId);
  if (existing) {
    db.prepare('UPDATE event_reports SET summary=?, patients_seen=?, finished_at=?, finished_by_name=?, updated_at=?, synced_rev=NULL, content_rev=NULL WHERE id=?')
      .run(JSON.stringify(summary), summary.patients_seen, now(), (actor && actor.full_name) || null, now(), existing.id);
  } else {
    db.prepare(`INSERT INTO event_reports (uid, event_id, summary, patients_seen, finished_at, finished_by_name, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), eventId, JSON.stringify(summary), summary.patients_seen, now(),
        (actor && actor.full_name) || null, now(), now());
  }
  audit(actor, 'rebuild_report', 'event', eventId, `${summary.patients_seen} patient(s) recounted from a backup`);
  return { ok: true, event_id: eventId, event_name: summary.event_name, summary };
}

// Remove every patient record for an event from THIS device and, via tombstones,
// from the cloud and every other station. Irreversible by design — the caller is
// expected to have exported a backup first, which the UI enforces.
/* ------------------------------------------------------------------ */
/*  Finishing a clinic — the pre-flight and the export interlock       */
/* ------------------------------------------------------------------ */

// Finishing a clinic is the single most destructive act in the app, and until
// v1.11.0 it was also the least guarded one. `finishEvent` deletes every patient
// row for the event; `xrays` is ON DELETE CASCADE with foreign_keys = ON, and the
// deletion is tombstoned, so **every x-ray image is destroyed here, in the cloud,
// and on every other laptop**. What survives is two integers in the kept summary.
//
// The sibling "Delete this clinic's patient data" button has refused to arm
// until an export succeeded since v1.6.0 — but that gate lived in the admin
// screen, so it protected one button and not the other, and not at all if the
// channel was reached any other way. This moves it to where the deletion
// actually happens.
//
// The receipt is a LOCAL setting on purpose. `settings` is not a sync entity, so
// exporting on the front-desk laptop does not license the deletion from the
// dentist's. The machine that pulls the trigger is the machine that must be
// holding a copy.
const exportReceiptKey = (evId) => `export_receipt_event_${Number(evId)}`;
// v1.14.0: how many patient-record rows of a clinic have ever arrived here from
// the clinic cloud. An export records the count; anything that arrives after it
// is not in that file. A LOCAL setting, like the receipt.
const arrivalsKey = (evId) => `sync_arrivals_event_${Number(evId)}`;
function syncArrivals(eventId) { return Number(getSetting(arrivalsKey(eventId)) || 0) || 0; }

function recordClinicExport(eventId, info) {
  const evId = Number(eventId || getSetting('active_event_id'));
  if (!evId) return null;
  const receipt = {
    at: now(),
    patients: Number((info && info.patients) || 0),
    xlsxPath: (info && info.xlsxPath) || null,
    backupPath: (info && info.backupPath) || null,
    arrivals: info && Number.isFinite(Number(info.arrivals)) && info.arrivals !== null ? Number(info.arrivals) : syncArrivals(evId),
  };
  setSetting(exportReceiptKey(evId), JSON.stringify(receipt));
  return receipt;
}

function lastClinicExport(eventId) {
  const evId = Number(eventId || getSetting('active_event_id'));
  if (!evId) return null;
  const raw = getSetting(exportReceiptKey(evId));
  return raw ? safeJson(raw, null) : null;
}

// What is still outstanding, so the confirmation can say it in numbers instead
// of "this cannot be undone" and hope.
function finishPreflight(eventId) {
  const evId = Number(eventId || getSetting('active_event_id'));
  const ev = db.prepare('SELECT id, uid, name FROM events WHERE id = ?').get(evId);
  if (!ev) throw new Error('Event not found.');
  const one = (sql, ...args) => db.prepare(sql).get(...args).n;
  const patients = one('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?', evId);
  // Signed up online and never came, and nobody has said so yet. Finishing now
  // records every one of them as a patient SEEN, permanently — the kept totals
  // cannot be corrected once the records are gone.
  const unmarkedNoShows = noShowCandidates(evId).length;
  // Anyone the clinic has not finished with. These people are still in the
  // building; their records are about to be deleted out from under them.
  //
  // Read from the PATIENT's status. It used to read triage.status, which is
  // never set to 'dismissed' by anything, so a patient an admin checked out
  // before their visit was marked complete was counted as still queued.
  const queued = one(
    `SELECT COUNT(*) AS n FROM patients
      WHERE event_id = ? AND status NOT IN ('completed', 'dismissed', 'no_show')`, evId) - unmarkedNoShows;
  // Seen by a clinician, never signed off. Not an error — signing off is
  // optional — but it is the last moment anyone can do it.
  const unsigned = one(
    `SELECT COUNT(*) AS n FROM patients p JOIN treatments x ON x.patient_id = p.id
      WHERE p.event_id = ? AND COALESCE(x.locked, 0) = 0`, evId);
  const xrays = one(
    'SELECT COUNT(*) AS n FROM patients p JOIN xrays x ON x.patient_id = p.id WHERE p.event_id = ?', evId);
  const lastExport = lastClinicExport(evId);
  // An export from before the last half-dozen patients is worse than no export,
  // because it looks like protection.
  //
  // Counted from the AUDIT LOG, not from `updated_at`. Those columns look like
  // the obvious answer and are the wrong one: they are sync bookkeeping, written
  // when collectSyncRows notices a row's content hash has moved, not when the
  // row is written. saveTreatment never touches treatments.updated_at at all, so
  // on a clinic that is offline all day — the normal case — it stays NULL while
  // the chart fills up. audit_log.created_at is stamped by the write itself.
  let changesSinceExport = 0;
  if (lastExport && lastExport.at) {
    changesSinceExport = one(
      `SELECT COUNT(*) AS n FROM audit_log a JOIN patients p ON p.id = a.entity_id
        WHERE a.entity = 'patient' AND p.event_id = ? AND a.created_at > ?`,
      evId, lastExport.at);
  }
  // Rows that reached this laptop from other stations AFTER the export — a
  // check-out, a chart, an x-ray still downloading when the file was saved.
  // The export does not hold them, and finishing deletes them everywhere. A
  // receipt from before v1.14 has no count; every arrival counted since the
  // upgrade came after it, so 0 is the right starting point.
  const arrivalsSinceExport = lastExport ? Math.max(0, syncArrivals(evId) - (Number(lastExport.arrivals) || 0)) : 0;
  return {
    event_id: evId,
    event_uid: ev.uid || null,
    event_name: ev.name,
    patients,
    queued,
    unmarked_no_shows: unmarkedNoShows,
    unsigned,
    xrays,
    last_export: lastExport,
    changes_since_export: changesSinceExport,
    arrivals_since_export: arrivalsSinceExport,
    // Nothing left to lose: a clinic whose records were already purged can be
    // closed without exporting an empty file first.
    needs_export: patients > 0 && (!lastExport || arrivalsSinceExport > 0),
  };
}

function purgeEventPatients(actor, eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  if (!ev) throw new Error('Event not found.');
  // ALWAYS keep the de-identified totals before the people go. Previously only
  // "Finish clinic" did this, so the Delete button — the one that unlocks right
  // after an export — destroyed the clinic's reporting figures outright.
  captureEventSummary(actor, evId);
  ensureUids(); // nothing can be tombstoned that has no uid yet
  const patients = db.prepare('SELECT id, uid FROM patients WHERE event_id = ?').all(evId);
  const tomb = db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
     VALUES (?,?,?,?,NULL,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at`
  );
  // Deleting the patient row locally cascades to the chart, but the CLOUD holds
  // each row separately — so every child needs its own tombstone. Miss them and
  // the consent signatures and x-ray images (the most identifying data in the
  // system) stay in the cloud forever and are re-served to every station.
  const CHILDREN = [['triage', 'triage'], ['treatments', 'treatment'], ['consents', 'consent'], ['xrays', 'xray']];
  const tx = db.transaction(() => {
    for (const p of patients) {
      for (const [table, entity] of CHILDREN) {
        for (const c of db.prepare(`SELECT uid FROM ${table} WHERE patient_id = ?`).all(p.id)) {
          if (c.uid) tomb.run(c.uid, entity, ev.uid || null, stampToDelete(entity, c.uid), now());
        }
      }
      if (p.uid) tomb.run(p.uid, 'patient', ev.uid || null, stampToDelete('patient', p.uid), now());
      db.prepare('DELETE FROM patients WHERE id = ?').run(p.id);
    }
    // A purged patient's rows may also be parked in the orphan buffer waiting for
    // a parent that will never come back; drop them or they are re-applied later.
    const purged = patients.map((p) => p.uid).filter(Boolean);
    const drop = db.prepare('DELETE FROM sync_pending WHERE uid = ? OR patient_uid = ?');
    for (const u of purged) drop.run(u, u);
    writePendingMirror();
  });
  tx();
  persistStamp();
  // A clinic whose records have been taken off the machines is over. Leaving it
  // active meant the first new walk-in made the event look live again, which hid
  // the kept report and restarted the count from one.
  db.prepare('UPDATE events SET active = 0 WHERE id = ?').run(evId);
  const horizon = pickHorizon();
  db.prepare("UPDATE events SET selected_at = NULL WHERE id = ?").run(evId);
  setSetting('active_event_cleared_at', horizon);
  persistStamp();
  resolveActiveEvent({ strict: true });
  audit(actor, 'purge', 'event', evId, `${patients.length} patient record(s) removed`);
  return { ok: true, removed: patients.length, event_uid: ev.uid || null };
}

// Close a clinic: keep the de-identified figures, remove every patient record.
function finishEvent(actor, eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  if (!ev) throw new Error('Event not found.');
  // The interlock. See recordClinicExport above for why the receipt is local.
  const pre = finishPreflight(evId);
  if (pre.needs_export && pre.last_export) {
    throw new Error(`Export “${ev.name}” again before finishing it — ${pre.arrivals_since_export} record(s) arrived from other stations`
      + ' after the last export, so that file does not hold them, and finishing deletes them from every station.'
      + ' Use “Export clinic (Excel + backup)” under Backup & Export.');
  }
  if (pre.needs_export) {
    throw new Error(`Export “${ev.name}” before finishing it — finishing deletes all ${pre.patients} patient record(s)`
      + `${pre.xrays ? ` and ${pre.xrays} x-ray image(s)` : ''} from this computer, the clinic cloud and every other station.`
      + ' Use “Export clinic (Excel + backup)” under Backup & Export first.');
  }
  const summary = captureEventSummary(actor, evId);
  const purged = purgeEventPatients(actor, evId);
  db.prepare('UPDATE events SET active = 0 WHERE id = ?').run(evId);
  const horizon = pickHorizon();
  db.prepare("UPDATE events SET selected_at = NULL WHERE id = ?").run(evId);
  // A finished clinic stops taking sign-ups — anyone registering after this
  // point would land in a clinic nobody is watching. This is safe where the
  // v1.6.6 rule was not: that one INFERRED "closed" from a synced `active`
  // flag and took live clinics down with it. This is one deliberate act on one
  // named clinic, and an admin can reopen the link in a single click.
  db.prepare('UPDATE events SET prereg_open = 0 WHERE id = ?').run(evId);
  setSetting('active_event_cleared_at', horizon);
  persistStamp();
  resolveActiveEvent({ strict: true });
  audit(actor, 'finish', 'event', evId, `${purged.removed} record(s) purged; report kept; pre-registration closed`);
  return { ok: true, summary, removed: purged.removed, event_uid: ev.uid || null };
}

function listEventReports() {
  return db.prepare(`SELECT r.*, e.name AS event_name, e.location AS event_location, e.start_date
                     FROM event_reports r LEFT JOIN events e ON e.id = r.event_id
                     ORDER BY r.finished_at DESC`).all()
    .map((r) => ({ ...r, summary: safeJson(r.summary, {}) }));
}

function exportEventJson(eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  const patients = db.prepare('SELECT * FROM patients WHERE event_id = ?').all(evId).map((p) => {
    const full = getPatient(p.id);
    return full;
  });
  return { exported_at: now(), event, patients };
}

/* ================================================================== */
/*  v1.1.0 — CLOUD SYNC (row-level, uid-keyed, last-write-wins)        */
/*  Offline-first: these functions are only driven by cloud.js when an */
/*  admin enables sync. Dirtiness is content-based (a row's syncable   */
/*  fields are hashed) so no write path had to change.                 */
/* ================================================================== */

const ENTITY_TABLE = { event: 'events', staffdir: 'staff_directory', user: 'users', report: 'event_reports', patient: 'patients', triage: 'triage', treatment: 'treatments', consent: 'consents', xray: 'xrays' };
// 'user' is applied right after 'event' (a scoped staff account is parented to an
// event, exactly like a patient) and before patients.
// 'staffdir' has no parent at all (it is the clinic's standing list of people,
// not a row belonging to any one clinic), so it sits beside 'event'.
const APPLY_ORDER = ['event', 'staffdir', 'user', 'report', 'patient', 'triage', 'treatment', 'consent', 'xray'];
// Syncable payload columns per entity (fixed order -> stable content hash).
const SYNC_COLS = {
  event: ['name', 'location', 'start_date', 'end_date', 'languages', 'active', 'created_at', 'selected_at', 'prereg_open'],
  // Staff account. salt+hash travel so the account can sign in on every laptop;
  // event scoping travels via event_uid (the parent), NULL for global admins.
  user: ['username', 'full_name', 'role', 'salt', 'hash', 'active', 'created_at'],
  // v1.6.7: a person who has worked a clinic. Parentless — it outlives every
  // event. salt+hash travel for the same reason they do on an account: so a
  // returning volunteer's login works on whichever laptop adds them back.
  staffdir: ['username', 'full_name', 'role', 'salt', 'hash', 'last_event_name', 'last_used_at', 'times_served', 'created_at'],
  patient: ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'demographics', 'medical_history', 'dental_history', 'status', 'created_at', 'dismissed_at', 'dismissed_by_name', 'arrived_at', 'arrived_by_name'],
  triage: ['complaint', 'flags', 'checklist', 'teeth', 'teeth_notes', 'notes', 'xray_count', 'xray_station', 'assigned_to', 'status', 'triage_signature', 'triage_signer_name', 'triaged_at', 'bp_systolic', 'bp_diastolic', 'heart_rate', 'vitals_at', 'blood_thinner', 'blood_thinner_detail', 'route', 'routed_at', 'emt_review', 'emt_signed_off', 'bp_rechecks', 'triaged_by_name', 'vitals_by_name', 'routed_by_name', 'station_notes'],
  treatment: ['fillings', 'extractions', 'cleaning', 'anesthetic', 'other_procedures', 'clinical_notes', 'provider_name', 'provider_signature', 'locked', 'addenda', 'completed_at', 'completed_by_name'],
  consent: ['type', 'version', 'language', 'signer_name', 'relationship', 'signature_png', 'signed_at', 'tooth_numbers', 'amended_by', 'amended_at'],
  xray: ['station', 'image_png', 'note', 'created_at', 'tooth'],
  // v1.6.0: the de-identified totals a finished clinic leaves behind. Event-
  // scoped like a patient, so it survives on the server after the PHI is gone.
  report: ['summary', 'patients_seen', 'finished_at', 'finished_by_name', 'created_at'],
};
// Denormalized name field -> the local user-id column it is resolved from.
const NAME_SOURCE = {
  dismissed_by_name: 'dismissed_by', triaged_by_name: 'triaged_by',
  vitals_by_name: 'vitals_by', routed_by_name: 'routed_by', completed_by_name: 'completed_by',
};

// v1.15.0 — FIELD-LEVEL MERGING. A record travels whole, so a laptop that had
// not yet received someone else's change, and then changed a DIFFERENT field
// of the same record, sent its stale copy of every other field with a newer
// stamp — and it won everywhere. The front desk pressing "They're here" on a
// patient the vitals station had already sent on put them back to "checked
// in": they never reached the dentist. Each field (or group of fields that
// must change together) now carries the stamp of its own last change, inside
// the record as `_fs`, and a laptop receiving a record keeps, field by field,
// whichever is newer. When that differs from what it received, it sends the
// merged record back, so the cloud, and every laptop once it next syncs, ends
// up with both changes. The cloud stores `_fs` with the record and needs no
// change; laptops on an older version ignore it, and a record without `_fs`
// is applied whole, as before.
// X-rays are left out: one writer, and hashing every image twice is not free.
const FIELD_MERGE = new Set(['event', 'staffdir', 'user', 'report', 'patient', 'triage', 'treatment', 'consent']);
// Fields that only make sense together change together.
const FIELD_GROUPS = {
  patient: [['status', 'dismissed_at', 'dismissed_by_name'], ['arrived_at', 'arrived_by_name']],
  triage: [['triage_signature', 'triage_signer_name'], ['triaged_at', 'triaged_by_name']],
  treatment: [['provider_name', 'provider_signature']],
  user: [['salt', 'hash']],
  staffdir: [['salt', 'hash']],
  consent: [['signer_name', 'relationship', 'signature_png', 'signed_at']],
};
// Lists that are only ever added to: both sides' entries are kept.
const UNION_FIELDS = { triage: new Set(['station_notes']), treatment: new Set(['addenda']) };
const _fieldGroups = {};
function fieldGroups(entity) {
  if (_fieldGroups[entity]) return _fieldGroups[entity];
  const cols = SYNC_COLS[entity];
  const groupOf = new Map();
  for (const g of (FIELD_GROUPS[entity] || [])) for (const c of g) groupOf.set(c, g);
  const out = [], seen = new Set();
  for (const c of cols) {
    if (seen.has(c)) continue;
    const g = (groupOf.get(c) || [c]).filter((x) => cols.includes(x));
    g.forEach((x) => seen.add(x));
    out.push({ key: g[0], cols: g });
  }
  return (_fieldGroups[entity] = out);
}
const valueOf = (v) => (v === undefined ? null : v);
function groupHashes(entity, data) {
  const out = {};
  for (const g of fieldGroups(entity)) {
    out[g.key] = crypto.createHash('sha256').update(JSON.stringify(g.cols.map((c) => valueOf(data[c])))).digest('hex').slice(0, 16);
  }
  return out;
}
// A record made here and never sent: its empty fields were not anyone's
// decision, so they are stamped below every real one. (Two laptops can each
// start the same patient's vitals record before either has the other's; the
// one with the blood pressure in it must not lose to the empty one.)
const EMPTY_STAMP = '0';
const isEmptyValue = (v) => v == null || v === '' || v === 0 || v === '0' || v === '[]' || v === '{}';
// ...and so were the values a record starts with (a vitals record is made
// 'waiting' by whichever station touches the patient first).
const START_VALUES = { triage: { status: 'waiting' } };
const isStartValue = (entity, col, v) => isEmptyValue(v) || (START_VALUES[entity] && START_VALUES[entity][col] === v);
const maxStamp = (a, b) => (String(a || '') > String(b || '') ? String(a || '') : String(b || ''));
function getFieldState(table, uid) {
  const r = db.prepare('SELECT fh, fs, at, sg FROM sync_fields WHERE tbl = ? AND uid = ?').get(table, uid);
  return r ? { fh: safeJson(r.fh, {}) || {}, fs: safeJson(r.fs, {}) || {}, at: r.at || '', sg: r.sg || '' } : null;
}
// fs is kept compact: only the groups stamped differently from the version.
function setFieldState(table, uid, fh, fs, at, sg) {
  db.prepare(`INSERT INTO sync_fields (tbl, uid, fh, fs, at, sg) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(tbl, uid) DO UPDATE SET fh = excluded.fh, fs = excluded.fs, at = excluded.at, sg = excluded.sg`)
    .run(table, uid, JSON.stringify(fh), JSON.stringify(compactFs(fs, at)), String(at || ''), sg || '');
}
function moveFieldState(table, fromUid, toUid) {
  if (!fromUid || fromUid === toUid) return;
  db.prepare('DELETE FROM sync_fields WHERE tbl = ? AND uid = ?').run(table, toUid);
  db.prepare('UPDATE sync_fields SET uid = ? WHERE tbl = ? AND uid = ?').run(toUid, table, fromUid);
}
// On the wire only the fields stamped differently from the record itself.
function compactFs(fs, rowStamp) {
  const out = {};
  for (const [k, v] of Object.entries(fs || {})) if (v !== String(rowStamp || '')) out[k] = v;
  return out;
}
function expandFs(entity, fs, rowStamp) {
  const out = {};
  for (const g of fieldGroups(entity)) out[g.key] = fs && typeof fs[g.key] === 'string' ? fs[g.key] : String(rowStamp || '');
  return out;
}
// What this laptop knows about a record's fields, group by group: the stamp of
// the value it holds, or null for a value changed here and not yet stamped;
// and `base`, the stamp of the version it holds (a new stamp goes past it).
//   s — the content signature of the row as it stands
function fieldStamps(entity, table, row, data, s) {
  const st = getFieldState(table, row.uid);
  const rowAt = String(row.updated_at || '');
  const fs = {};
  const groups = fieldGroups(entity);
  if (st && st.sg === s) {
    // Exactly the version the state describes.
    for (const g of groups) fs[g.key] = st.fs[g.key] || st.at;
    return { fs, base: st.at };
  }
  if (st && s !== row.synced_rev) {
    // Changed here since: the groups that differ are this laptop's edits.
    const h = groupHashes(entity, data);
    for (const g of groups) fs[g.key] = st.fh[g.key] === h[g.key] ? (st.fs[g.key] || st.at) : null;
    return { fs, base: st.at };
  }
  if (!st && row.content_rev == null && row.synced_rev == null) {
    // Made here, never stamped or sent: what is empty was nobody's decision.
    for (const g of groups) fs[g.key] = g.cols.every((c) => isStartValue(entity, c, data[c])) ? EMPTY_STAMP : null;
    return { fs, base: '' };
  }
  if (s === row.synced_rev || s === row.content_rev) {
    // As last sent or received — or as an older version of the app (which keeps
    // no field state) stamped or received it: one stamp for every field.
    for (const g of groups) fs[g.key] = rowAt;
    return { fs, base: rowAt };
  }
  // Changed since, with nothing to tell which fields: the whole record, as
  // before field stamps.
  for (const g of groups) fs[g.key] = null;
  return { fs, base: rowAt };
}
// Both sides' entries of an add-only list, oldest first, each once. When the
// incoming list already holds every local entry it is kept exactly as it came.
const entryKey = (e) => JSON.stringify([e.at || '', e.note || '', e.by_name || '', e.station || '']);
function unionList(local, incoming) {
  const lo = (safeJson(local, []) || []).filter((e) => e && typeof e === 'object');
  const inc = (safeJson(incoming, []) || []).filter((e) => e && typeof e === 'object');
  const have = new Set(inc.map(entryKey));
  if (lo.every((e) => have.has(entryKey(e)))) return valueOf(incoming);
  const seen = new Set(), out = [];
  for (const e of [...lo, ...inc]) {
    const k = entryKey(e);
    if (seen.has(k)) continue;
    seen.add(k); out.push(e);
  }
  out.sort((x, y) => String(x.at || '').localeCompare(String(y.at || '')));
  return JSON.stringify(out);
}
const sameValue = (a, b) => JSON.stringify(valueOf(a)) === JSON.stringify(valueOf(b));
// Merge an incoming record into the local one, field by field. Returns the
// merged values and stamps, whether they are exactly what came in, and the
// stamp a re-send must go past.
function mergeFields(entity, table, localRow, incoming, inFs, inAt) {
  const localData = buildData(entity, localRow);
  const known = fieldStamps(entity, table, localRow, localData, sig(localData));
  // A change made here and not yet stamped is stamped now, past the version it
  // was made on.
  let pending = null;
  const pendingStamp = () => (pending || (pending = stampAfter(maxStamp(known.base, localRow.updated_at))));
  const data = {}, fs = {};
  const unions = UNION_FIELDS[entity];
  for (const g of fieldGroups(entity)) {
    const mine = known.fs[g.key] == null ? pendingStamp() : known.fs[g.key];
    if (unions && unions.has(g.key)) {
      data[g.key] = unionList(localData[g.key], incoming[g.key]);
      fs[g.key] = maxStamp(mine, inFs[g.key]);
      continue;
    }
    const takeIn = inFs[g.key] > mine;
    for (const c of g.cols) data[c] = takeIn ? valueOf(incoming[c]) : valueOf(localData[c]);
    fs[g.key] = takeIn ? inFs[g.key] : mine;
  }
  // Two stations at once: one marks a pre-registration a no-show while the
  // front desk confirms the patient is here. They are here.
  if (entity === 'patient' && data.status === NO_SHOW && data.arrived_at) {
    const demo = safeJson(data.demographics, {}) || {};
    delete demo.no_show_at; delete demo.no_show_by_name;
    data.status = 'checked_in';
    data.demographics = JSON.stringify(demo);
    const past = stampAfter(maxStamp(maxStamp(known.base, localRow.updated_at), inAt));
    fs.status = past; fs.demographics = past;
  }
  const equalsIncoming = SYNC_COLS[entity].every((c) => sameValue(data[c], incoming[c]));
  const changedHere = !SYNC_COLS[entity].every((c) => sameValue(data[c], localData[c]));
  return { data, fs, equalsIncoming, changedHere, base: maxStamp(known.base, inAt) };
}

function nameOfId(uid) { if (!uid) return null; const u = db.prepare('SELECT full_name FROM users WHERE id = ?').get(uid); return u ? u.full_name : null; }
// A globally-unique, totally-ordered revision stamp: a strictly-increasing
// per-device ISO time, PERSISTED across restarts (so a wall-clock rewind can't
// hand out an older stamp), with the device id appended so two devices can never
// produce an identical stamp. String comparison of these stamps is therefore a
// deterministic total order — used identically for the pull cursor AND for
// last-write-wins on both the server and the client, so ms-level ties can neither
// skip a row at a page boundary nor cause the two devices to disagree.
let _lastStamp = null;
function monotonicIso() {
  if (_lastStamp == null) _lastStamp = getSetting('cloud_last_stamp') || '';
  let t = now();
  if (t <= _lastStamp) t = new Date(Date.parse(_lastStamp || t) + 1).toISOString();
  _lastStamp = t;
  return t;
}
function stampNow() {
  return monotonicIso() + '@' + (getSetting('cloud_device_id') || '0');
}
function persistStamp() { if (_lastStamp) setSetting('cloud_last_stamp', _lastStamp); }
// v1.15.0: a stamp just past `base`, or the clock's own next stamp if that is
// later. Every change is stamped past the version it replaces. Before, a laptop
// whose clock ran behind another's — or edited a record a laptop with a fast
// clock had just touched — stamped its change OLDER than the version it was
// changing: the cloud kept the old version, the other laptops ignored the
// change, and only this laptop showed it (the Eugene clinic, Nov 2026: patients
// sent on from vitals who never reached the dentist). Only the one record is
// moved past: a laptop's wrong clock does not spread to anything else.
function stampAfter(base) {
  const s = stampNow();
  const t = Date.parse(String(base || '').split('@')[0]);
  if (!base || !Number.isFinite(t) || s > String(base)) return s;
  return new Date(t + 1).toISOString() + '@' + (getSetting('cloud_device_id') || '0');
}
// The stamp a record's deletion must go past: the version this laptop holds.
function stampToDelete(entity, uid) {
  const table = ENTITY_TABLE[entity];
  if (!table || !uid) return stampNow();
  const st = FIELD_MERGE.has(entity) ? getFieldState(table, uid) : null;
  const row = db.prepare(`SELECT updated_at FROM ${table} WHERE uid = ?`).get(uid);
  return stampAfter(maxStamp(st && st.at, row && row.updated_at));
}
function sig(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex'); }
function uidOf(table, id) { if (!id) return null; const r = db.prepare(`SELECT uid FROM ${table} WHERE id = ?`).get(id); return r ? r.uid : null; }
function localIdByUid(table, uid) { if (!uid) return null; const r = db.prepare(`SELECT id FROM ${table} WHERE uid = ?`).get(uid); return r ? r.id : null; }

// Build the ordered, stable payload object for a row (denormalizing names).
function buildData(entity, row, cols) {
  const out = {};
  for (const col of (cols || SYNC_COLS[entity])) {
    if (NAME_SOURCE[col]) {
      // Keep an already-stored name verbatim (including an empty string synced
      // from a peer) so its content hash is stable and it isn't re-pushed every
      // cycle; only resolve from the local user id when the column is null.
      out[col] = row[col] != null ? row[col] : (nameOfId(row[NAME_SOURCE[col]]) || null);
    } else {
      out[col] = row[col] === undefined ? null : row[col];
    }
  }
  return out;
}

// What a column must hold when the incoming row simply does not have it — an
// export or a sync payload written by an older build that predates the column.
// Writing NULL into a NOT NULL column threw, which took out the WHOLE restore
// (zero patients came back from an older backup) and silently dropped synced
// charts one row at a time. Cached: the schema does not change at runtime.
const _colInfo = {};
function columnDefaults(table) {
  if (_colInfo[table]) return _colInfo[table];
  const map = {};
  for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) {
    if (!c.notnull || c.pk) continue;
    // A column's DEFAULT only applies when the column is OMITTED from the
    // INSERT — passing an explicit NULL still violates NOT NULL. So every
    // not-null column needs a value here, using its declared default when it
    // has one (unwrapping SQLite's quoting) and a type-appropriate empty when
    // it does not.
    if (c.dflt_value !== null && c.dflt_value !== undefined) {
      const d = String(c.dflt_value);
      map[c.name] = /^'.*'$/.test(d) ? d.slice(1, -1) : (/^-?\d+(\.\d+)?$/.test(d) ? Number(d) : d);
    } else {
      map[c.name] = /INT|REAL|NUM/i.test(c.type || '') ? 0 : '';
    }
  }
  _colInfo[table] = map;
  return map;
}
// Value to write for `col`, substituting a safe default only where NULL is not
// allowed. A column that permits NULL still gets NULL, so nothing is invented.
function fillColumn(table, col, value) {
  if (value !== undefined && value !== null) return value;
  const d = columnDefaults(table);
  return Object.prototype.hasOwnProperty.call(d, col) ? d[col] : null;
}

// Give every syncable row a uid (once). Cheap, idempotent.
function ensureUids() {
  const tx = db.transaction(() => {
    for (const table of Object.values(ENTITY_TABLE)) {
      const missing = db.prepare(`SELECT id FROM ${table} WHERE uid IS NULL`).all();
      const upd = db.prepare(`UPDATE ${table} SET uid = ? WHERE id = ?`);
      for (const r of missing) upd.run(crypto.randomUUID(), r.id);
    }
  });
  tx();
}

// Local-change cursor: gather dirty rows (content sig != synced_rev) as sync
// envelopes. Stamps updated_at only when the content actually changed (tracked
// by content_rev) so an offline edit keeps its original timestamp for fair LWW.
// opts (all optional; with none, behaviour is exactly as before):
//   only        — entities to collect, e.g. ['xray']
//   skip        — entities to leave out, e.g. ['xray']
//   tombstones  — false to leave deletions for another batch (default true)
//   xrayBytes   — stop adding x-ray rows once their images reach this many
//                 bytes. At least ONE x-ray always goes, so a single large
//                 image still moves instead of being stuck behind the limit.
//
// Why the x-ray lane exists (v1.13.0): a batch was capped by ROW COUNT only, and
// every x-ray row carries the whole image. 400 rows could be 150MB, which no
// clinic connection uploads inside the request timeout — so the batch failed,
// was retried identically four seconds later, failed again, forever. The
// patient checked out at the top of that batch never reached the other laptops.
function collectSyncRows(max = 400, opts = {}) {
  ensureUids();
  const only = Array.isArray(opts.only) ? opts.only : null;
  const skip = Array.isArray(opts.skip) ? opts.skip : [];
  const xrayBudget = Number(opts.xrayBytes) > 0 ? Number(opts.xrayBytes) : Infinity;
  let xrayBytes = 0, xrayCount = 0, xraysTooBig = 0, truncated = false;
  const rows = [];
  const mark = [];
  const refused = getRefused();
  for (const entity of APPLY_ORDER) {
    if (rows.length >= max) break;
    if (only && !only.includes(entity)) continue;
    if (skip.includes(entity)) continue;
    const table = ENTITY_TABLE[entity];
    // X-rays are read one at a time, by id, and only until the budget is spent:
    // loading every image in the clinic into memory on every 4-second cycle just
    // to send three of them was the expensive part. (Not .iterate(): the loop
    // below writes, and better-sqlite3 refuses writes during an open read.)
    const isXray = entity === 'xray';
    // v1.14.0: with the signature cache, only the x-rays that are not known to
    // be clean are even looked at — a walk of a small index instead of hashing
    // every image in the clinic (0.3 ms against 741 ms for 200 films).
    const cacheOn = isXray && xraySigCacheOn();
    const source = !isXray
      ? db.prepare(`SELECT * FROM ${table}`).all()
      : cacheOn
        ? db.prepare(`SELECT x.id AS id, x.uid AS uid, s.sig AS sig FROM xrays AS x INDEXED BY idx_xrays_synced
                        LEFT JOIN xray_sig AS s ON s.id = x.id
                       WHERE s.sig IS NULL OR x.synced_rev IS NULL OR s.sig <> x.synced_rev
                          OR x.id IN (SELECT id FROM xray_unsent) ORDER BY x.id`).all()
        : db.prepare('SELECT id FROM xrays ORDER BY id').all();
    const resend = isXray ? new Set(db.prepare('SELECT id FROM xray_unsent').all().map((r) => r.id)) : null;
    const oneXray = isXray ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`) : null;
    // octet_length reads the stored size without reading the image (2 ms for
    // 200 films; LENGTH counts characters, which means reading every one).
    const xraySize = isXray ? db.prepare('SELECT octet_length(image_png) AS size FROM xrays WHERE id = ?') : null;
    const keepSig = cacheOn ? db.prepare('INSERT INTO xray_sig (id, sig) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET sig = excluded.sig') : null;
    // v1.15.0: records already settled (as sent or received) whose field state
    // is missing or out of date — held from before this version, or changed by
    // an older version of the app the laptop was put back on — get it now, so
    // their next change stamps only the fields it changed (see fieldStamps).
    const fieldSg = FIELD_MERGE.has(entity) ? new Map(db.prepare('SELECT uid, sg FROM sync_fields WHERE tbl = ?').all(table).map((r) => [r.uid, r.sg])) : null;
    const settle = [];
    for (const item of source) {
      if (rows.length >= max) { truncated = true; break; }
      const size = isXray ? (((xraySize.get(item.id) || {}).size) || 0) : 0;
      // Too big for the clinic cloud's row limit. It cannot be stored there, so
      // sending it fails every time — and because the lane always sends at
      // least one image, and this is the lowest unsent id, every image after it
      // was stuck behind it for good. addXray refuses these now; this catches
      // the ones saved by an older version or brought in by a restore.
      if (isXray && size > XRAY_SYNC_MAX_CHARS) { xraysTooBig++; continue; }
      // Refused and unchanged since: skip it without reading the image.
      if (cacheOn && item.sig && refused[`${table}:${item.uid}`] === item.sig) continue;
      if (isXray && xrayCount > 0 && xrayBytes + size > xrayBudget) { truncated = true; break; }
      const row = isXray ? oneXray.get(item.id) : item;
      if (!row) continue;
      const data = buildData(entity, row);
      let s = cacheOn ? item.sig : null;
      if (!s) { s = sig(data); if (cacheOn) keepSig.run(row.id, s); }
      if (s === row.synced_rev && !(resend && resend.has(row.id))) { // clean
        if (fieldSg && fieldSg.get(row.uid) !== s) settle.push([row.uid, groupHashes(entity, data), row.updated_at, s]);
        continue;
      }
      // The clinic cloud refused this exact content (too large to store). It is
      // tried again as soon as it changes, and not before: sending it again
      // unchanged can only be refused again, and used to hold up the rows
      // behind it.
      if (refused[`${table}:${row.uid}`] === s) continue;
      // Stamp updated_at only when the content is different from what it was
      // last stamped for (content_rev), keeping timestamps stable across retries.
      // v1.15.0: what is known of each field, and the version this one replaces.
      const known = FIELD_MERGE.has(entity) ? fieldStamps(entity, table, row, data, s) : null;
      let updatedAt = row.updated_at;
      let stamped = false;
      if (row.content_rev !== s || !updatedAt) {
        stamped = true;
        // (A restored record: past the deletion it undoes, too.)
        const undone = db.prepare('SELECT at FROM undeletes WHERE uid = ?').get(row.uid);
        if (row.content_rev == null && updatedAt && !String(updatedAt).includes('@') && !(known && known.base) && !(undone && undone.at)) {
          // First sync of a pre-existing row: KEEP its real edit time (fair LWW)
          // but append the device id so the stamp is still globally unique and
          // totally ordered (no page-boundary ties across devices).
          updatedAt = String(updatedAt) + '@' + (getSetting('cloud_device_id') || '0');
        } else {
          // Past the version this change was made on, whatever this laptop's
          // clock says (see stampAfter).
          updatedAt = stampAfter(maxStamp(maxStamp(known && known.base, row.updated_at), undone && undone.at));
        }
        db.prepare(`UPDATE ${table} SET updated_at = ?, content_rev = ? WHERE id = ?`).run(updatedAt, s, row.id);
      }
      // v1.15.0: each field's own stamp (see FIELD_MERGE). Fields changed here
      // since the last stamp take this one; the rest keep theirs.
      let fsWire = null;
      if (known) {
        const fs = {};
        for (const g of fieldGroups(entity)) fs[g.key] = known.fs[g.key] == null ? updatedAt : known.fs[g.key];
        if (stamped) setFieldState(table, row.uid, groupHashes(entity, data), fs, updatedAt, s);
        fsWire = compactFs(fs, updatedAt);
      }
      const reviving = !!db.prepare('SELECT 1 FROM undeletes WHERE uid = ?').get(row.uid);
      rows.push({
        entity, uid: row.uid,
        ...(reviving ? { undelete: true } : {}),
        // Patients and (event-scoped) staff both hang off an event; a global admin
        // has event_id NULL -> event_uid NULL (no parent, never deferred on apply).
        event_uid: (entity === 'patient' || entity === 'user' || entity === 'report') ? uidOf('events', row.event_id) : null,
        patient_uid: (entity !== 'event' && entity !== 'staffdir' && entity !== 'patient' && entity !== 'user' && entity !== 'report') ? uidOf('patients', row.patient_id) : null,
        deleted: 0, updated_at: updatedAt, data: fsWire ? { ...data, _fs: fsWire } : data,
      });
      mark.push({ table, id: row.id, sig: s, undelete: reviving ? row.uid : null });
      if (entity === 'xray') { xrayCount++; xrayBytes += String(row.image_png || '').length; }
    }
    if (settle.length) db.transaction(() => { for (const [uid, fh, at, sg] of settle) setFieldState(table, uid, fh, {}, at, sg); })();
  }
  // Deletions travel too. A tombstone carries a uid and nothing else, so a
  // purge reaches every other station and the cloud instead of being quietly
  // undone by the next pull.
  const wantTombs = opts.tombstones !== false;
  for (const tomb of (wantTombs ? db.prepare('SELECT * FROM tombstones WHERE synced_rev IS NULL').all() : [])) {
    if (rows.length >= max) break;
    rows.push({
      entity: tomb.entity, uid: tomb.uid,
      event_uid: tomb.event_uid || null, patient_uid: null,
      deleted: 1, updated_at: tomb.updated_at, data: {},
    });
    mark.push({ tombstone: tomb.uid });
  }
  persistStamp(); // survive restarts / clock rewinds
  // truncated: stopped at `max` or the byte budget, so more may be waiting.
  return { rows, mark, xraysTooBig, truncated: truncated || rows.length >= max };
}

// Confirm rows as synced (called after a successful push). Only marks clean if
// the content hasn't changed again since it was collected.
function markSynced(mark) {
  const tx = db.transaction(() => {
    for (const m of (mark || [])) {
      if (m.tombstone) {
        db.prepare("UPDATE tombstones SET synced_rev = 'sent' WHERE uid = ?").run(m.tombstone);
        continue;
      }
      // Not when it already says so: an UPDATE rewrites the whole row, and for
      // an x-ray that is the image.
      db.prepare(`UPDATE ${m.table} SET synced_rev = ? WHERE id = ? AND content_rev = ? AND synced_rev IS NOT ?`).run(m.sig, m.id, m.sig, m.sig);
      if (m.table === 'xrays') db.prepare('DELETE FROM xray_unsent WHERE id = ?').run(m.id);
      if (m.undelete) db.prepare('DELETE FROM undeletes WHERE uid = ?').run(m.undelete);
    }
  });
  tx();
}

// Apply remote envelopes into the local database (LWW), remapping parent uids to
// local ids and marking applied rows clean so they are never echoed back.
function applyRemoteRows(remoteRows) {
  // Order matters twice over, in OPPOSITE directions. Creations go parents
  // first, so a child always finds its parent. DELETIONS have to go children
  // first: 'patients.event_id' has no ON DELETE CASCADE, so deleting an event
  // while its patients are still here raises a foreign-key error. That error was
  // caught as a plain skip, which also rolled back the local tombstone — so a
  // clinic deleted on one laptop was silently never deleted on the others, and
  // nothing ever retried it.
  const DELETE_ORDER = APPLY_ORDER.slice().reverse();
  const rank = (r) => (r.deleted ? DELETE_ORDER.indexOf(r.entity) : APPLY_ORDER.indexOf(r.entity) + 100);
  const list = (remoteRows || []).slice().sort((a, b) => rank(a) - rank(b));
  let applied = 0, skipped = 0, deferred = 0, deleted = 0;
  const deferredRows = [];
  // v1.14.0: which clinic each applied row belongs to, counted per clinic, so
  // an export taken before rows arrived from another station is known to be
  // missing them (see finishPreflight).
  let arrivedIn = null;
  const applyOne = (env) => {
    const entity = env.entity, table = ENTITY_TABLE[entity];
    if (!table || !env.uid) { skipped++; return; }
    // A tombstone from another station (or the cloud purge): remove the record
    // here too. Children cascade via the schema's ON DELETE CASCADE.
    if (env.deleted) {
      const hit = db.prepare(`SELECT id, updated_at FROM ${table} WHERE uid = ?`).get(env.uid);
      // v1.15.0: the cloud never lets a deletion be undone except by a restore
      // (an undelete), so a copy here that is newer only because of this
      // laptop's own unsent change — or a merged record about to go back out —
      // can never win there; keeping it only left this laptop holding a patient
      // every other laptop had deleted, for good. The deletion wins, unless this
      // laptop is restoring the record itself, or its newer copy came from
      // another laptop through the cloud (which means the cloud took it after
      // the deletion: a restore made elsewhere).
      if (hit && hit.updated_at && env.updated_at && String(hit.updated_at) >= String(env.updated_at)) {
        const at = String(hit.updated_at);
        const own = !at.includes('@') || at.endsWith('@' + (getSetting('cloud_device_id') || '0'));
        const full = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(hit.id);
        const settled = sig(buildData(entity, full)) === full.synced_rev && full.content_rev !== '';
        const restoring = !!db.prepare('SELECT 1 FROM undeletes WHERE uid = ?').get(env.uid);
        if (restoring || (!own && settled)) { skipped++; return; }
      }
      if (hit) {
        try { db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(hit.id); deleted++; }
        catch (e) {
          // Still has children here (their tombstones are in a later page).
          // Hand it back so the cursor holds and the next pull retries it,
          // instead of losing the deletion to a swallowed error.
          if (/FOREIGN KEY/i.test(e.message || '')) { deferred++; deferredRows.push(env); return; }
          throw e;
        }
      } else skipped++;
      // Remember the deletion locally too. Without this the record is gone now
      // but any station still holding an old copy re-creates it on the next
      // sync — the patient reappears and the deletion looks like it never took.
      // Marked 'sent' because this tombstone came FROM the cloud.
      db.prepare(`INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
                  VALUES (?,?,?,?,'sent',?)
                  ON CONFLICT(uid) DO UPDATE SET updated_at = excluded.updated_at`)
        .run(env.uid, entity, env.event_uid || null, env.updated_at || stampNow(), now());
      return;
    }
    // Was this record deleted here? A deletion beats any copy that is not newer
    // than the deletion itself. A copy that IS newer means the record was
    // deliberately brought back (a restore, or an edit after the delete), so the
    // tombstone is retired and the row applies normally.
    const tomb = db.prepare('SELECT updated_at FROM tombstones WHERE uid = ?').get(env.uid);
    if (tomb) {
      if (!(env.updated_at && String(env.updated_at) > String(tomb.updated_at))) { skipped++; return; }
      db.prepare('DELETE FROM tombstones WHERE uid = ?').run(env.uid);
    }
    if (!env.data) { skipped++; return; }
    // v1.15.0: a record from a laptop that stamps its fields is merged field by
    // field (FIELD_MERGE), so an older record can still carry a newer field. One
    // without stamps — an older version of the app, or the online sign-up form —
    // is applied whole, the newer record winning, as before.
    const fieldwise = FIELD_MERGE.has(entity) && !!env.data._fs && typeof env.data._fs === 'object' && !Array.isArray(env.data._fs);
    const existing = db.prepare(`SELECT id, updated_at FROM ${table} WHERE uid = ?`).get(env.uid);
    if (existing && existing.updated_at && env.updated_at) {
      if (String(existing.updated_at) === String(env.updated_at)) { skipped++; return; } // the very version held here
      if (!fieldwise && existing.updated_at > env.updated_at) { skipped++; return; }
    }
    // Rebuild an ordered data object so the applied sig matches the origin's.
    const data = {};
    for (const col of SYNC_COLS[entity]) data[col] = env.data[col] === undefined ? null : env.data[col];
    const rowSig = sig(data);
    // Resolve parent local id. A child whose parent has not arrived yet is
    // parked and retried; but a child whose parent was deliberately DELETED here
    // has no home and never will, so parking it forever only crowds out the
    // orphans that are genuinely still waiting.
    const parentGone = (uid) => !!(uid && db.prepare('SELECT 1 FROM tombstones WHERE uid = ?').get(uid));
    const noParent = (uid) => { if (parentGone(uid)) { skipped++; return 'skip'; } deferred++; deferredRows.push(env); return 'defer'; };
    let parentCol = null, parentId = null;
    if (entity === 'patient' || entity === 'report') {
      parentCol = 'event_id'; parentId = localIdByUid('events', env.event_uid);
      if (!parentId) { noParent(env.event_uid); return; }
      // event_reports carries UNIQUE(event_id), and every station mints its own
      // uid when it finishes a clinic. Two stations finishing the same clinic
      // therefore collided, the INSERT was swallowed as a skip, and the two
      // laptops kept permanently different grant figures. Adopt the local row
      // (same rule 'user' and 'staffdir' already use) and let last-write-wins
      // reconcile the contents.
      if (entity === 'report' && !existing) {
        const dupe = db.prepare('SELECT id, uid, updated_at FROM event_reports WHERE event_id = ?').get(parentId);
        if (dupe) {
          if (dupe.updated_at && env.updated_at && String(dupe.updated_at) >= String(env.updated_at)) { skipped++; return; }
          db.prepare('UPDATE event_reports SET uid = ? WHERE id = ?').run(env.uid, dupe.id);
          moveFieldState('event_reports', dupe.uid, env.uid);
          return applyOne(env);
        }
      }
    }
    else if (entity === 'user') {
      // A staff account is parented to an event (NULL for a global admin). Defer a
      // scoped account whose event hasn't synced here yet; a NULL parent is fine.
      parentCol = 'event_id';
      if (env.event_uid) { parentId = localIdByUid('events', env.event_uid); if (!parentId) { noParent(env.event_uid); return; } }
      else parentId = null;
      // UNIQUE(username) guard: if a DIFFERENT local row already owns this username
      // (every device seeds its own 'admin'; two admins could also create the same
      // username offline), adopt that row's identity instead of a colliding INSERT
      // that would otherwise skip this account forever. LWW then reconciles fields.
      if (!existing) {
        const uname = env.data && env.data.username;
        const dupe = uname ? db.prepare('SELECT id, uid FROM users WHERE username = ?').get(uname) : null;
        if (dupe) { db.prepare('UPDATE users SET uid = ? WHERE id = ?').run(env.uid, dupe.id); moveFieldState('users', dupe.uid, env.uid); return applyOne(env); }
      }
    }
    else if (entity === 'staffdir') {
      // Parentless. Every laptop builds its own directory row for the same
      // person from its own accounts, so two uids can name one username; adopt
      // the local row rather than colliding with UNIQUE(username) for ever.
      if (!existing) {
        const uname = env.data && env.data.username;
        const dupe = uname ? db.prepare('SELECT id, uid FROM staff_directory WHERE username = ?').get(uname) : null;
        if (dupe) { db.prepare('UPDATE staff_directory SET uid = ? WHERE id = ?').run(env.uid, dupe.id); moveFieldState('staff_directory', dupe.uid, env.uid); return applyOne(env); }
      }
    }
    else if (entity !== 'event') {
      parentCol = 'patient_id'; parentId = localIdByUid('patients', env.patient_uid); if (!parentId) { noParent(env.patient_uid); return; }
      // Guard the UNIQUE(patient_id) tables (triage/treatments): if a row already
      // exists for this patient under a DIFFERENT uid, adopt it instead of a
      // colliding INSERT (can't happen in the normal single-check-in flow, but
      // keeps a stray/duplicate from wedging the whole batch).
      if (!existing && (table === 'triage' || table === 'treatments')) {
        const dupe = db.prepare(`SELECT id, uid FROM ${table} WHERE patient_id = ?`).get(parentId);
        if (dupe) { db.prepare(`UPDATE ${table} SET uid = ? WHERE id = ?`).run(env.uid, dupe.id); moveFieldState(table, dupe.uid, env.uid); return applyOne(env); }
      }
    }
    // v1.15.0: merge with what is here, field by field.
    let rowData = data, contentRev = rowSig, fsNew = null, changedHere = true, writeStamp = env.updated_at, stateAt = env.updated_at;
    if (FIELD_MERGE.has(entity)) {
      const inFs = expandFs(entity, fieldwise ? env.data._fs : null, env.updated_at);
      fsNew = inFs;
      if (existing && fieldwise) {
        const localRow = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(existing.id);
        const m = mergeFields(entity, table, localRow, data, inFs, env.updated_at);
        fsNew = m.fs;
        changedHere = m.changedHere;
        // An older record merged in never moves this record's version back.
        stateAt = m.base;
        writeStamp = m.base;
        if (!m.equalsIncoming) {
          // This laptop holds a newer value of some field than the record that
          // came in. The cloud holds the incoming record (synced_rev); the
          // merged one goes back out, stamped past both (an empty content_rev
          // makes the next collection stamp it).
          rowData = m.data;
          contentRev = '';
        }
      }
    }
    const cols = [...SYNC_COLS[entity]];
    // A payload from a laptop on an older build simply has no value for a column
    // added since. Writing NULL there failed the NOT NULL constraint, the row was
    // swallowed by the per-row catch as a plain "skipped", and the cursor moved
    // on — so the chart was never retried. The patient arrived with no complaint,
    // no vitals and no route: present on one station, blank on another.
    // rowSig is deliberately computed from `data` above, NOT from these values,
    // so the content hash still matches the origin's and the row stays clean.
    const vals = cols.map((c) => fillColumn(table, c, rowData[c]));
    const extraCols = ['uid', 'updated_at', 'synced_rev', 'content_rev'];
    const extraVals = [env.uid, env.updated_at, rowSig, contentRev];
    if (parentCol) { extraCols.push(parentCol); extraVals.push(parentId); }
    if (existing) {
      // Include the parent FK (event_id / patient_id) in the UPDATE so a row that
      // was re-parented on another device (e.g. moved to the shared clinic event)
      // actually moves here too — not just on first INSERT.
      const upCols = [...cols, 'updated_at', 'synced_rev', 'content_rev'];
      const upVals = [...vals, writeStamp, rowSig, contentRev];
      if (parentCol) { upCols.push(parentCol); upVals.push(parentId); }
      const setSql = upCols.map((c) => `${c} = ?`).join(', ');
      db.prepare(`UPDATE ${table} SET ${setSql} WHERE id = ?`).run(...upVals, existing.id);
    } else {
      const allCols = [...cols, ...extraCols];
      const ph = allCols.map(() => '?').join(', ');
      db.prepare(`INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${ph})`).run(...vals, ...extraVals);
    }
    if (fsNew) setFieldState(table, env.uid, groupHashes(entity, rowData), fsNew, stateAt, sig(rowData));
    // Nothing new reached this laptop (every incoming field was older): not an
    // arrival, though the merged record still goes back out.
    if (!changedHere) { skipped++; return; }
    if (parentCol === 'event_id' && entity !== 'user') arrivedIn = parentId;
    else if (parentCol === 'patient_id') {
      const p = db.prepare('SELECT event_id FROM patients WHERE id = ?').get(parentId);
      arrivedIn = p ? p.event_id : null;
    }
    applied++;
  };
  // Each row is applied in its own transaction so one malformed/poison row can
  // never roll back or wedge the whole pull batch — it is counted and skipped.
  // The arrival is counted in the same transaction as the row: counted after
  // the loop, a crash part-way through a page left rows applied and never
  // counted — and the page, pulled again, finds them already here.
  const applyCounted = db.transaction((env) => {
    arrivedIn = null;
    applyOne(env);
    if (arrivedIn) setSetting(arrivalsKey(arrivedIn), String(syncArrivals(arrivedIn) + 1));
  });
  for (const env of list) {
    try { applyCounted(env); }
    catch (e) { skipped++; }
  }
  persistStamp();
  // If any event synced in, re-resolve the clinic's active event so a "Set active"
  // performed on another laptop takes effect here too (highest selected_at wins).
  if (list.some((e) => e.entity === 'event')) resolveActiveEvent();
  // deferredRows = children whose parent wasn't present in THIS batch. The caller
  // (cloud.js) holds the sync cursor back so they are re-pulled, never lost.
  // Deletions are reported separately so a caller (and the user-facing toast)
  // can say "brought in" and "removed" honestly instead of lumping them together.
  return { applied, skipped, deferred, deleted, deferredRows };
}

// Cloud config/state lives in the settings table under a cloud_ prefix.
// v1.2.3: the app ships ALWAYS-ONLINE. Every install auto-connects to the clinic
// cloud below with zero setup; the only thing a clinic ever changes is the simple
// Online / Run-offline switch (cloud_mode). Advanced users can still override the
// URL/key, and those saved values win over these baked defaults.
const DEFAULT_CLOUD = {
  url: 'https://little-block-222a.randy-982.workers.dev',
  key: 'randy',
};
function getSyncMeta() {
  const savedUrl = (getSetting('cloud_url') || '').trim();
  const savedKey = (getSetting('cloud_key') || '').trim();
  const url = savedUrl || DEFAULT_CLOUD.url;
  const key = savedKey || DEFAULT_CLOUD.key;
  // Online unless the clinic explicitly chose to run offline (no wifi).
  const mode = getSetting('cloud_mode') === 'offline' ? 'offline' : 'online';
  return {
    url, key, mode,
    enabled: mode === 'online' && !!url && !!key,
    usingDefaultCloud: !savedUrl,
    deviceId: getSetting('cloud_device_id') || '',
    cursor: getSetting('cloud_cursor') || '',
    lastPush: getSetting('cloud_last_push') || '',
    lastOk: getSetting('cloud_last_ok') || '',
    lastError: getSetting('cloud_last_error') || '',
  };
}
function setSyncMeta(patch) {
  const map = { url: 'cloud_url', key: 'cloud_key', mode: 'cloud_mode', deviceId: 'cloud_device_id', cursor: 'cloud_cursor', lastPush: 'cloud_last_push', lastOk: 'cloud_last_ok', lastError: 'cloud_last_error' };
  for (const [k, v] of Object.entries(patch || {})) {
    // Back-compat: an `enabled` boolean maps onto the online/offline mode.
    if (k === 'enabled') { setSetting('cloud_mode', v ? 'online' : 'offline'); continue; }
    if (!map[k]) continue;
    setSetting(map[k], v == null ? '' : String(v));
  }
  return getSyncMeta();
}
// Recovery hatch: forget where this station had got to and re-read the whole
// clinic from the cloud on the next sync. Used by Admin -> Cloud -> "Re-sync
// everything" when a station is missing patients the others can see. Applying
// rows is idempotent (last-write-wins), so nothing local is lost or duplicated.
//
// v1.14.0: it also clears the lane cursors and the list of refused rows, and
// bumps the sync generation — all in one transaction — so a cycle already in
// flight against the old cursor cannot save its place back over the reset when
// it finishes (see commitPull). It does NOT forget which database this laptop
// syncs with: that names the database its "already sent" marks refer to, and
// forgetting it meant a database replaced behind the address after a Re-sync
// was never noticed — this laptop's records already sent to the old one were
// never sent to the new one. Only startOver forgets it.
function resetSyncCursor() {
  db.transaction(() => {
    setSetting('cloud_cursor', '');
    setSetting('cloud_pending', '[]');
    db.exec('DELETE FROM sync_pending');
    lastMirror = '[]';
    setSetting('cloud_lanes', '');
    setSetting('cloud_refused', '');
    setSetting('cloud_sync_state', '');
    setSetting('cloud_sync_gen', String(syncGen() + 1));
  })();
  return { ok: true };
}

/* ---- v1.14.0: lane cursors ----------------------------------------------
 * A v1.14 server hands rows out in four lanes, each with its own cursor:
 *   e  deletions, clinics and the volunteer list
 *   p  staff accounts, reports, patients
 *   k  everything else clinical (vitals, treatment, consents)
 *   x  x-ray images
 * so a laptop that has fallen behind gets every check-out before the image
 * backlog, instead of behind it. The single cursor older versions use
 * (cloud_cursor) is kept equal to the LOWEST lane, so a laptop that goes back
 * to an older version re-reads a little more than it needs to — never less.
 * See cloud/SYNC_CONTRACT.md.
 */
const LANES = ['e', 'p', 'k', 'x'];
const isSeq = (v) => /^\d+$/.test(String(v == null ? '' : v));

// Bumped by every reset. A pull captures it when it starts and commits only if
// it is unchanged, so a reset always wins over a cycle that was already running.
function syncGen() { return Number(getSetting('cloud_sync_gen') || 0) || 0; }

// The lane cursors to ask from. null when the single cursor is still the old
// timestamp kind, which lanes cannot start from (that laptop pulls the old way
// until the counter switch-over in cloud.js has run).
function getSyncLanes() {
  const C = getSetting('cloud_cursor') || '';
  const Cn = C === '' ? 0 : (isSeq(C) ? Number(C) : null);
  if (Cn == null) return null;
  const J = safeJson(getSetting('cloud_lanes'), null);
  let lanes;
  const valid = J && J.v === 1 && LANES.every((L) => isSeq(J[L])) && isSeq(J.base);
  if (!valid) lanes = { e: Cn, p: Cn, k: Cn, x: Cn };
  else if (String(J.base) === C) lanes = { e: Number(J.e), p: Number(J.p), k: Number(J.k), x: Number(J.x) };
  // The single cursor moved forward without the lanes: a page pulled the old
  // way (an older server, or an older version of this app). Everything up to
  // it has been read, so no lane needs to start below it.
  else if (Cn > Number(J.base)) lanes = { e: Math.max(Number(J.e), Cn), p: Math.max(Number(J.p), Cn), k: Math.max(Number(J.k), Cn), x: Math.max(Number(J.x), Cn) };
  // It moved BACK: a reset by an older version. Start every lane from there.
  else lanes = { e: Cn, p: Cn, k: Cn, x: Cn };
  // ONE-TIME HEAL. The server before v1.14 could hand out a row's number before
  // the row was stored, and a laptop pulling at that moment stepped past it for
  // good. Re-reading the three clinical lanes from the start is cheap (no
  // images) and recovers anything lost that way. Re-sync everything recovers
  // the images too.
  if (getSetting('cloud_lanes_heal') !== 'v1') { lanes.e = 0; lanes.p = 0; lanes.k = 0; }
  return lanes;
}

// Save where a pull got to — lanes (v2) or a single cursor (legacy) — together
// with the rows still waiting for a parent and the server's identity, in ONE
// transaction, after the page has been applied. Returns false (saving nothing)
// if a reset happened since the pull began.
//
// v1.13 saved the cursor after every page but the waiting rows only when the
// loop ended, so a crash or a failed page in between lost the rows the cursor
// had already stepped past.
function commitPull({ gen, lanes, cursor, pending, instance, state } = {}) {
  let ok = false;
  db.transaction(() => {
    if (gen != null && syncGen() !== gen) return;
    if (lanes) {
      const L = {};
      for (const k of LANES) L[k] = Number(lanes[k]);
      if (!LANES.every((k) => Number.isSafeInteger(L[k]) && L[k] >= 0)) throw new Error('bad lane cursor');
      const m = Math.min(L.e, L.p, L.k, L.x);
      setSetting('cloud_lanes', JSON.stringify({ v: 1, ...L, base: String(m) }));
      setSetting('cloud_cursor', String(m));
      setSetting('cloud_lanes_heal', 'v1');
    } else if (cursor != null) {
      setSetting('cloud_cursor', String(cursor));
    }
    if (pending) savePending(pending);
    if (instance) setSetting('cloud_server_instance', String(instance));
    if (state) setSetting('cloud_sync_state', JSON.stringify(state));
    ok = true;
  })();
  return ok;
}

// What the last successful pull knew about how complete this laptop is. Kept
// on disk so a laptop that has lost the network (or been restarted) can still
// say it was behind when it last heard from the cloud.
function getSyncState() { return safeJson(getSetting('cloud_sync_state'), null); }

// The server sends this app's own rows back as stubs — uid and stamp, no data —
// instead of a second copy of every image it just uploaded. A stub is only
// accepted if applying the full row would change nothing here. Returns the
// stubs that fail that test; the caller then asks for the full rows instead.
function echoMissing(stubs) {
  const missing = [];
  for (const st of (stubs || [])) {
    const table = ENTITY_TABLE[st.entity];
    if (!table || !st.uid) continue; // applyRemoteRows would skip it too
    const stamp = String(st.updated_at || '');
    const loc = db.prepare(`SELECT updated_at FROM ${table} WHERE uid = ?`).get(st.uid);
    const tomb = db.prepare('SELECT updated_at FROM tombstones WHERE uid = ?').get(st.uid);
    const locOk = !!(loc && loc.updated_at != null && String(loc.updated_at) >= stamp);
    const tombOk = !!(tomb && String(tomb.updated_at) >= stamp);
    const fine = st.deleted ? (loc ? locOk : tombOk) : (tombOk || locOk);
    if (!fine) missing.push(st);
  }
  return missing;
}

// Rows the clinic cloud refused to store (too large), by content hash. Bounded:
// a row that falls off the list is simply tried again.
const REFUSED_CAP = 1000;
function getRefused() { return safeJson(getSetting('cloud_refused'), {}) || {}; }
function markRefused(marks) {
  const list = getRefused();
  for (const m of (marks || [])) {
    if (!m || m.tombstone || !m.table || !m.sig) continue;
    const r = db.prepare(`SELECT uid FROM ${m.table} WHERE id = ?`).get(m.id);
    if (!r || !r.uid) continue;
    const k = `${m.table}:${r.uid}`;
    delete list[k];
    list[k] = m.sig;
  }
  const keys = Object.keys(list);
  for (const k of keys.slice(0, Math.max(0, keys.length - REFUSED_CAP))) delete list[k];
  setSetting('cloud_refused', JSON.stringify(list));
  return Math.min(keys.length, REFUSED_CAP);
}

// Push everything again — for a laptop now talking to a DIFFERENT clinic
// database (a new address, or the same address with a new database behind it).
// Only the "already sent" marks are cleared; the stamps stay, so the copies
// that go up carry their original times and last-write-wins is unaffected.
function markAllDirty() {
  db.transaction(() => {
    for (const table of Object.values(ENTITY_TABLE)) {
      if (table === 'xrays') db.prepare('INSERT OR IGNORE INTO xray_unsent (id) SELECT id FROM xrays').run();
      else db.prepare(`UPDATE ${table} SET synced_rev = NULL`).run();
    }
    db.prepare('UPDATE tombstones SET synced_rev = NULL').run();
    setSetting('cloud_refused', '');
  })();
}

// How many x-rays this laptop still has to send, and how many bytes. Uses the
// signature cache, so it reads no images: an x-ray with no kept hash yet counts
// as unsent until the next collect looks at it.
function xrayBacklog() {
  if (!xraySigCacheOn()) return { count: null, bytes: null };
  const ids = db.prepare(`SELECT x.id AS id, x.uid AS uid, s.sig AS sig FROM xrays AS x INDEXED BY idx_xrays_synced
                            LEFT JOIN xray_sig AS s ON s.id = x.id
                           WHERE s.sig IS NULL OR x.synced_rev IS NULL OR s.sig <> x.synced_rev
                              OR x.id IN (SELECT id FROM xray_unsent)`).all();
  const size = db.prepare('SELECT octet_length(image_png) AS size FROM xrays WHERE id = ?');
  const refused = getRefused();
  // stuck: held here and never going to the cloud — too big for it, or refused
  // by it (chart rows too). They exist on this laptop and nowhere else, so the
  // other laptops are told, and their Finish says so.
  // A refused chart row counts only while it still exists with the content
  // that was refused; an entry for a row since edited, sent or deleted is
  // dropped (it used to be reported for ever, and named on every Finish).
  let count = 0, bytes = 0, stuck = 0, pruned = false;
  for (const k of Object.keys(refused)) {
    if (k.startsWith('xrays:')) continue;
    const [table, uid] = k.split(':');
    let row = null;
    try { row = /^[a-z_]+$/.test(table) ? db.prepare(`SELECT content_rev FROM ${table} WHERE uid = ?`).get(uid) : null; } catch (_e) { row = null; }
    if (row && row.content_rev === refused[k]) stuck++;
    else { delete refused[k]; pruned = true; }
  }
  for (const { id, uid, sig: kept } of ids) {
    if (kept && refused[`xrays:${uid}`] === kept) { stuck++; continue; } // refused by the cloud; will not be sent
    const n = (size.get(id) || {}).size || 0;
    if (n > XRAY_SYNC_MAX_CHARS) { stuck++; continue; } // can never be sent
    count++; bytes += n;
  }
  if (pruned) setSetting('cloud_refused', JSON.stringify(refused));
  return { count, bytes, stuck };
}

function ensureDeviceId() {
  let id = getSetting('cloud_device_id');
  if (!id) { id = crypto.randomUUID(); setSetting('cloud_device_id', id); }
  return id;
}

// A small, persistent buffer of pulled rows whose parent wasn't present yet
// (e.g. a treatment arriving before its patient). They are retried on every
// pull until their parent shows up, so the pull cursor can always move forward
// instead of wedging — and no row is ever dropped.
// Sized for a whole clinic day's records rather than a single queue, so a
// station that pulls a big backlog (or re-reads everything after a "Re-sync
// everything") never has to drop a child whose parent lands later in the run.
// If it ever does overflow, the oldest are kept — they are the ones whose parent
// is most likely already on its way — and a re-sync recovers the rest.
//
// v1.14.0: never truncated. Dropping a row here lost it for good — the cursor
// had already moved past it — and a laptop catching up on a whole clinic can
// legitimately hold more than 5000 for a moment. PENDING_WARN is now only the
// size at which the Management card says so.
const PENDING_WARN = 5000;
function getSyncPending() {
  return db.prepare('SELECT env FROM sync_pending ORDER BY rowid').all().map((r) => safeJson(r.env, null)).filter(Boolean);
}
function setSyncPending(rows) { db.transaction(() => savePending(Array.isArray(rows) ? rows : []))(); }
// Make the table hold exactly `rows`, writing only the difference. One row per
// uid: if two versions of a row are waiting, the newer is the one that would
// win on apply anyway (last-write-wins), so keeping it alone changes nothing.
function savePending(rows) {
  const want = new Map();
  for (const r of rows) {
    if (!r || !r.uid) continue; // applyRemoteRows never parks one of these
    const cur = want.get(r.uid);
    if (!cur || String(r.updated_at || '') >= String(cur.updated_at || '')) want.set(r.uid, r);
  }
  const have = new Map(db.prepare('SELECT uid, updated_at FROM sync_pending').all().map((x) => [x.uid, x.updated_at]));
  const del = db.prepare('DELETE FROM sync_pending WHERE uid = ?');
  let changed = false;
  for (const uid of have.keys()) if (!want.has(uid)) { del.run(uid); changed = true; }
  const put = db.prepare(`INSERT INTO sync_pending (uid, updated_at, entity, patient_uid, event_uid, deleted, env) VALUES (?, ?, ?, ?, ?, ?, ?)
                          ON CONFLICT(uid) DO UPDATE SET updated_at = excluded.updated_at, entity = excluded.entity,
                            patient_uid = excluded.patient_uid, event_uid = excluded.event_uid, deleted = excluded.deleted, env = excluded.env`);
  for (const [uid, r] of want) {
    const stamp = String(r.updated_at || '');
    if (have.get(uid) === stamp) continue; // already saved, exactly this version
    put.run(uid, stamp, r.entity || null, r.patient_uid || null, r.event_uid || null, r.deleted ? 1 : 0, JSON.stringify(r));
    changed = true;
  }
  if (changed || lastMirror == null) writePendingMirror();
}
// Add rows to the table without removing any (a newer version of a row wins).
function mergePending(rows) {
  const have = new Map(db.prepare('SELECT uid, updated_at FROM sync_pending').all().map((x) => [x.uid, x.updated_at]));
  const put = db.prepare(`INSERT INTO sync_pending (uid, updated_at, entity, patient_uid, event_uid, deleted, env) VALUES (?, ?, ?, ?, ?, ?, ?)
                          ON CONFLICT(uid) DO UPDATE SET updated_at = excluded.updated_at, entity = excluded.entity,
                            patient_uid = excluded.patient_uid, event_uid = excluded.event_uid, deleted = excluded.deleted, env = excluded.env`);
  for (const r of rows) {
    if (!r || !r.uid) continue;
    const stamp = String(r.updated_at || '');
    if (have.has(r.uid) && String(have.get(r.uid)) >= stamp) continue;
    put.run(r.uid, stamp, r.entity || null, r.patient_uid || null, r.event_uid || null, r.deleted ? 1 : 0, JSON.stringify(r));
    have.set(r.uid, stamp);
  }
  writePendingMirror();
}
// v1.12 and v1.13 keep their waiting rows in the cloud_pending setting. A laptop
// put back on one of them reads that, and its cursor is already past the rows
// (the cursor it gets is the lowest lane), so without this it would never
// apply them. Mirrored: the waiting rows of up to 256 KB each — vitals,
// consents, small images — up to 2 MB in all, oldest first. A large image
// left out is still in the table, and is applied once this version is back.
const MIRROR_ROW_MAX = 256 * 1024;
const MIRROR_MAX = 2 * 1024 * 1024;
let lastMirror = null;
function writePendingMirror() {
  const out = [];
  let total = 2;
  for (const r of db.prepare('SELECT env FROM sync_pending WHERE octet_length(env) <= ? ORDER BY rowid').iterate(MIRROR_ROW_MAX)) {
    if (total + r.env.length + 1 > MIRROR_MAX) break; // ends the iteration: nothing past 2 MB is read
    out.push(r.env); total += r.env.length + 1;
  }
  const text = '[' + out.join(',') + ']';
  if (text === lastMirror) return;
  setSetting('cloud_pending', text);
  lastMirror = text;
}
// How many records wait for a parent, and how many of them are x-rays, without
// loading them. Deletions waiting for their children's deletions to arrive are
// left out (nothing is missing), and with a clinic's uid so is a row known to
// belong to a DIFFERENT clinic. A chart row waiting for its patient cannot say
// which clinic it is for, so it always counts.
function pendingCounts(eventUid) {
  const r = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(entity = 'xray'), 0) AS x FROM sync_pending
                         WHERE deleted = 0 AND (? IS NULL OR event_uid IS NULL OR event_uid = ?)`).get(eventUid || null, eventUid || null);
  return { rows: r.n, xrays: r.x };
}
function eventUid(eventId) { return eventId ? uidOf('events', eventId) : null; }
// See cloud.js (XRAY_UNMARK_PER_CYCLE). Returns how many were cleared.
function unmarkResendXrays(n) {
  const r = db.prepare(`UPDATE xrays SET synced_rev = NULL WHERE id IN (
      SELECT u.id FROM xray_unsent AS u JOIN xrays AS x ON x.id = u.id WHERE x.synced_rev IS NOT NULL LIMIT ?)`).run(n);
  return r.changes;
}
// Start over against a different database: reset AND re-send everything, in
// one transaction. As two, a laptop killed between them (marking every row to
// send is the slow part) came back reset but with nothing marked, and never
// sent its records to the new database.
function startOver() {
  db.transaction(() => {
    resetSyncCursor();
    markAllDirty();
    // Everything is marked to send again, so the database it was sent to no
    // longer matters; the next page records the new one.
    setSetting('cloud_server_instance', '');
  })();
}

function close() {
  if (db) db.close();
  db = null;
}

module.exports = {
  init, close,
  login, listUsers, createUser, updateUser, deleteUser, clearEventStaff,
  listStaffDirectory, addStaffFromDirectory, forgetStaff,
  ensureClinicAccounts, resetClinicAccountPassword, isClinicAccount, CLINIC_ACCOUNT_PASSWORD,
  listEvents, createEvent, updateEvent, setActiveEvent, setEventActive, setEventPreregOpen, deleteEvent, getActiveEvent,
  addTreatmentNote, reopenTreatment,
  createPatient, startVisitFromExisting, updatePatient, deletePatient, getPatient, listPatients, searchAllPatients, patientHistory,
  listIncompletePatients, deleteIncompletePatients,
  saveVitals, routePatient, updateConsentTeeth, addPatientConsent, dismissPatient, adminMovePatient, patientAudit, importPatientFromPortable,
  arrivalReadiness, confirmArrival, routeFromVisitType, visitNeedsSurgeryConsent,
  saveTriage, saveTreatment,
  addXray, updateXrayTooth, getXray, listXrays, deleteXray,
  recordClinicExport, lastClinicExport, finishPreflight, clinicReport,
  addStationNote, listStationNotes,
  markNoShow, undoNoShow, markNoShows, noShowCandidates,
  rebaselineTriageSig, syncRowState, setSyncRowState,
  dashboardStats, listAudit, audit,
  backupTo, exportEventJson,
  exportClinicBundle, importClinicBundle, buildEventSummary, captureEventSummary, rebuildSummaryFromBundle,
  mergeSummaries, reportRollup,
  purgeEventPatients, finishEvent, listEventReports,
  getSetting, setSetting,
  // v1.1.0 cloud sync
  collectSyncRows, applyRemoteRows, markSynced, getSyncMeta, setSyncMeta, ensureDeviceId,
  getSyncPending, setSyncPending, resetSyncCursor,
  // v1.14.0 lanes
  syncGen, getSyncLanes, commitPull, getSyncState, echoMissing, getRefused, markRefused, markAllDirty,
  xrayBacklog, syncArrivals, PENDING_WARN, pendingCounts, startOver, eventUid, unmarkResendXrays,
};
