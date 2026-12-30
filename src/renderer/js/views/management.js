import { el, clear, toast, modal, add } from '../dom.js';
import { api } from '../api.js';
import { icon } from '../icons.js';
import { store } from '../store.js';
import { statusPill } from './dashboard.js';

// v1.4.0 — Admin management console. A live, cloud-synced overview of every
// patient in the clinic where an administrator can override the flow: move a
// patient to any stage, re-open a finished record, check them out, or remove a
// bad record. Also surfaces the cloud connection so the admin can confirm the
// whole system is talking to the shared server.
const routeLabel = (r) => (r === 'dentist' ? 'Dentist' : r === 'hygienist' ? 'Hygienist' : r === 'both' ? 'Dentist + Hygienist' : '—');
const fmtTime = (ts) => { if (!ts) return ''; const d = new Date(ts); return isNaN(d) ? '' : d.toLocaleTimeString(); };

export function renderManagement(ctx) {
  const root = el('div', { class: 'view' });
  paint();
  return root;

  async function paint() {
    let patients = [];
    try { patients = await api.listPatients({}); } catch (e) { patients = []; }
    const live = patients.filter((p) => p.status !== 'dismissed' && p.status !== 'no_show');
    const done = patients.filter((p) => p.status === 'dismissed');
    clear(root);
    add(root,
      el('div', { class: 'view-head' }, [
        el('div', {}, [
          el('h1', {}, ['Management']),
          el('p', { class: 'view-sub' }, ['Oversee every patient in the clinic and override the flow when you need to.']),
        ]),
        el('button', { class: 'btn btn--ghost btn--sm', onClick: paint }, [icon('refresh', { size: 15 }), 'Refresh']),
      ]),
      cloudCard(),
      tableCard(`In the clinic (${live.length})`, live, false),
      done.length ? tableCard(`Checked out today (${done.length})`, done, true) : el('span'),
    );
  }

  /* ---------- Cloud connection card ---------- */
  function cloudCard() {
    const body = el('div', { class: 'inline-row', style: 'gap:var(--space-3); flex-wrap:wrap; align-items:center;' }, [
      el('span', { class: 'subtle small' }, ['Checking cloud…']),
    ]);
    const card = el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [icon('globe', { size: 15 }), 'Cloud connection']),
      body,
    ]);
    (async () => {
      let st = null;
      try { st = await api.cloudStatus(); } catch (_) { st = null; }
      clear(body);
      if (!st) { body.append(el('span', { class: 'subtle small' }, ['Cloud status unavailable.'])); return; }
      const pill = st.online
        ? el('span', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), st.lastError && st.reachable === false ? 'Reconnecting' : st.caughtUp === false ? 'Online · catching up' : (st.lastError ? 'Reconnecting' : (st.lastOk ? 'Online · synced ' + fmtTime(st.lastOk) : 'Online'))])
        : el('span', { class: 'pill pill--neutral' }, ['Offline mode']);
      // A warning that does not apply is null, and append(null) prints the word
      // "null" — so only the parts that exist go in.
      body.append(...[
        pill,
        el('span', { class: 'subtle small' }, [`pushed ${st.pushed || 0} · pulled ${st.pulled || 0} · applied ${st.applied || 0}`]),
        st.xraysTooBig
          ? el('span', { class: 'pill pill--warning', title: 'Saved on this laptop by an older version. Too large for the clinic cloud, so they stay here instead of blocking every other upload.' },
            [`${st.xraysTooBig} x-ray(s) too large to share`])
          : null,
        // v1.14.0: how complete this laptop's copy is, in the terms that matter
        // at the end of a clinic.
        st.online && st.imagesBehind
          ? el('span', { class: 'pill pill--warning', title: 'Images other stations took that are still downloading to this laptop. Check-outs and charts arrive first.' },
            [`X-rays still arriving: ${st.imagesBehind}${st.imagesBehindExact === false ? '+' : ''}`])
          : null,
        st.online && st.toSend && st.toSend.xrays
          ? el('span', { class: 'pill pill--neutral', title: 'Images taken on this laptop that are still uploading.' },
            [`X-rays still sending: ${st.toSend.xrays}${st.toSend.bytes ? ` (≈${Math.max(1, Math.round(st.toSend.bytes / 1048576))} MB)` : ''}`])
          : null,
        st.online && st.orphans
          ? el('span', { class: st.orphansWarn ? 'pill pill--warning' : 'pill pill--neutral', title: 'Records that arrived before the patient they belong to. They are applied as soon as the patient arrives.' },
            [`Waiting for their patient: ${st.orphans}`])
          : null,
        // v1.15.0: on the old clinic server a laptop can occasionally miss a
        // change for good (it is what the v1.14 server fixed).
        st.online && st.serverOutdated
          ? el('span', { class: 'pill pill--warning', title: `The clinic cloud is running an old server${st.serverVersion ? ` (v${st.serverVersion})` : ''}. On it a laptop can now and then miss a change another laptop made. Paste the new cloud/worker.js into Cloudflare — see Admin → Cloud.` },
            ['Clinic server out of date'])
          : st.online && st.serverSwitchedOff
            ? el('span', { class: 'pill pill--warning', title: 'The clinic server has its new way of syncing switched off (its SYNC_V2 setting). See Admin → Cloud.' },
              ['New sync switched off on the server'])
            : null,
        st.rowsRefused
          ? el('span', { class: 'pill pill--warning', title: 'Too large for the clinic cloud to store. They stay on this laptop, and are tried again if they are edited.' },
            [`Refused by the cloud: ${st.rowsRefused}`])
          : null,
        ...((st.online && st.peers) || []).map((p) => el('span', { class: 'pill pill--neutral', title: 'Another station that still has records it has not uploaded.' },
          [`${p.who || 'Another station'}: ${p.xrays ? `${p.xrays} x-ray(s) still to send` : p.clinical ? 'records still to send' : `${p.stuck} record(s) the cloud cannot take`}`])),
        el('button', { class: 'btn btn--ghost btn--sm', onClick: async () => { try { await api.cloudSyncNow(); toast('Sync run', 'success'); paint(); } catch (e) { toast(e.message, 'error'); } } }, [icon('refresh', { size: 14 }), 'Sync now']),
        st.url ? el('button', { class: 'btn btn--ghost btn--sm', title: 'Open the server health page in your browser', onClick: () => api.openExternal(String(st.url).replace(/\/+$/, '') + '/health') }, [icon('globe', { size: 14 }), 'Open server page']) : el('span'),
      ].filter(Boolean));
    })();
    return card;
  }

  /* ---------- Patient table ---------- */
  function tableCard(title, list, isDone) {
    const rows = list.map((p) => el('tr', {}, [
      el('td', {}, [el('strong', {}, [`${p.last_name}, ${p.first_name}`]), p.on_thinner ? el('span', { class: 'pill pill--danger', style: 'margin-left:6px' }, ['Blood thinner']) : el('span')]),
      el('td', { class: 'num' }, [p.age != null ? String(p.age) : '—']),
      el('td', {}, [statusPill(p.status)]),
      el('td', {}, [el('span', { class: p.route ? 'pill pill--teal' : 'subtle small' }, [routeLabel(p.route)])]),
      el('td', {}, [actions(p, isDone)]),
    ]));
    return el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [icon('records', { size: 15 }), title]),
      el('div', { class: 'data-table-wrap' }, [
        el('table', { class: 'data-table' }, [
          el('thead', {}, [el('tr', {}, ['Patient', 'Age', 'Stage', 'Going to', 'Manage'].map((h) => el('th', {}, [h])))]),
          el('tbody', {}, rows.length ? rows : [el('tr', {}, [el('td', { colspan: 5, class: 'empty' }, ['Nobody is in the clinic right now.'])])]),
        ]),
      ]),
    ]);
  }

  function actions(p, isDone) {
    const move = async (target, verb) => {
      try { await api.movePatient(p.id, target); toast(`${p.first_name} ${p.last_name} — ${verb}`, 'success'); paint(); }
      catch (e) { toast(e.message, 'error'); }
    };
    const btn = (ic, label, onClick, cls) => el('button', { class: `btn ${cls || 'btn--ghost'} btn--sm`, onClick }, [icon(ic, { size: 14 }), label]);
    const wrap = el('div', { class: 'inline-row', style: 'margin:0; gap:8px; flex-wrap:wrap; justify-content:flex-end;' });
    // Open the patient in the station that matches their stage. This is the
    // action taken nine times out of ten, so it is the only one carrying weight.
    wrap.append(btn('chevron', 'Open', () => ctx.navigate(stationFor(p), { id: p.id }), 'btn--primary'));

    // The overrides used to sit beside it as five more buttons of the same
    // size. Eight rows of that is fifty-six buttons on one screen, and at
    // laptop width they did not fit at all — the row wrapped three deep and
    // the table ran off the edge of the pane. They are one decision ("where
    // should this patient be instead?"), so they are now one control. Every
    // destination is still one gesture away and nothing was removed.
    // Backward moves come first (walking a patient back up the flow), then
    // forward. "Check-in" is the full rewind: not confirmed present, not
    // signed off, not assigned onward — their recorded vitals are kept.
    const TARGETS = isDone
      ? [['reopen', 'Re-open for editing', 're-opened for editing'],
         ['checkin', 'Back to check-in', 'sent back to check-in']]
      : [['checkin', 'Back to check-in', 'sent back to check-in'],
         ['emt', 'Back to vitals (EMT)', 'sent back to vitals'],
         ['dentist', 'To the dentist', 'sent to the dentist'],
         ['hygienist', 'To the hygienist', 'sent to the hygienist'],
         ['dismiss', 'Check out', 'checked out']];
    const moveSel = el('select', {
      class: 'input input--sm select move-select',
      title: 'Move this patient to another station. Recorded vitals are always kept.',
      'aria-label': `Move ${p.first_name} ${p.last_name} to another station`,
      onChange: (e) => {
        const t = TARGETS.find((x) => x[0] === e.target.value);
        e.target.selectedIndex = 0; // always snap back to the prompt
        if (t) move(t[0], t[2]);
      },
    }, [
      el('option', { value: '' }, ['Move to…']),
      ...TARGETS.map(([value, label]) => el('option', { value }, [label])),
    ]);
    wrap.append(moveSel);
    wrap.append(el('button', {
      class: 'btn btn--danger btn--sm', title: 'Delete this patient record',
      onClick: async () => {
        const ok = await modal({ title: 'Delete patient record?', body: `Permanently delete ${p.first_name} ${p.last_name}'s record? This cannot be undone.`, confirmText: 'Delete', cancelText: 'Cancel' });
        if (!ok) return;
        try { await api.deletePatient(p.id); toast('Record deleted', 'success'); paint(); } catch (e) { toast(e.message, 'error'); }
      },
    }, [icon('trash', { size: 14 })]));
    return wrap;
  }

  function stationFor(p) {
    if (p.status === 'checked_in') return store.can('admin', 'emt', 'triage') ? 'emt' : 'records';
    if (p.status === 'dismissed' || p.status === 'completed') return store.can('admin', 'checkout') ? 'checkout' : 'records';
    if (p.route === 'hygienist') return store.can('admin', 'hygienist') ? 'hygienist' : 'records';
    return store.can('admin', 'doctor') ? 'provider' : 'records';
  }
}
