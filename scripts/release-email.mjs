// Builds the "new version" email that the release workflow sends.
//
// Reads the published release's notes and keeps only the newest section
// ("New in vX — ..."), one line per change, so the email is a short note and
// the full notes stay one click away. Writes a complete email message (headers
// and body) for curl to send over SMTP, and prints the subject and text to the
// log. Nothing here sends anything.
//
// Environment:
//   NOTES_FILE  file holding the release notes (markdown)
//   VERSION     e.g. 1.15.0
//   BUILD       the build number
//   TAG         the release tag, e.g. v1.15.0-build.87
//   REPO        owner/name on GitHub
//   MAIL_FROM   sender address (only written into the message, never printed)
//   MAIL_TO     recipient address
//   OUT_FILE    where to write the message
import fs from 'node:fs';

const MAX_ITEMS = 8;

const strip = (s) => s
  .replace(/\*\*([^*]+)\*\*/g, '$1')
  .replace(/\*([^*]+)\*/g, '$1')
  .replace(/`([^`]+)`/g, '$1')
  .replace(/\s+/g, ' ')
  .trim();

const endWithStop = (s) => (/[.!?:]$/.test(s) ? s : s + '.');

function firstSentence(s) {
  const m = s.match(/^(.{20,}?[.!?])\s/);
  return m ? m[1] : s;
}

// Picks the newest section out of the release notes.
export function summarize(notes) {
  const lines = String(notes || '').replace(/\r/g, '').split('\n');
  const start = lines.findIndex((l) => /^\*\*New in v/.test(l.trim()));
  if (start < 0) return null;

  const head = lines[start].trim();
  const title = (head.match(/^\*\*New in (v[^*]+?)\*\*/) || [])[1] || '';
  const headline = title.split(/\s+—\s+/).slice(1).join(' — ').trim();
  const aside = strip((head.match(/\*\*\s*\*\(([^)]*)\)\*\s*$/) || [])[1] || '');

  const items = [];
  const subheads = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trimEnd();
    if (/^\*\*From v/.test(line.trim())) break;           // the previous version's notes
    const sub = line.match(/^\*([^*].*[^*])\*$/);          // "*Faster on the laptop*"
    if (sub) { subheads.push(endWithStop(strip(sub[1]))); continue; }
    const m = line.match(/^- (.*)$/);                    // top-level bullets only
    if (!m) continue;
    const text = m[1];
    const bold = text.match(/^\*\*(.+?)\*\*/);
    let item = bold ? strip(bold[1]) : firstSentence(strip(text));
    // "**Tested the way it happened:** real copies..." reads wrong cut at the colon.
    if (bold && item.endsWith(':')) item += ' ' + firstSentence(strip(text.slice(bold[0].length)));
    item = item.replace(/\s*[—–-]\s*$/, '');
    items.push(endWithStop(item));
  }
  // A big release is split into parts under sub-headings; the headings are the
  // short version of it.
  return { headline, aside, items: subheads.length ? subheads : items };
}

export function buildEmail({ version, build, tag, repo, notes, date = new Date() }) {
  const s = summarize(notes);
  const releaseUrl = `https://github.com/${repo}/releases/tag/${tag}`;
  const setupUrl = `https://github.com/${repo}/releases/download/${tag}/Caring-Hands-Setup-${version}.exe`;
  const day = date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Los_Angeles' });

  const subject = `Caring Hands v${version} is ready` + (s && s.headline ? ` — ${s.headline}` : '');

  const out = [];
  out.push('Hello,', '');
  out.push(`A new version of Caring Hands is out: v${version} (build ${build}, ${day}).`, '');
  if (s && s.items.length) {
    out.push(s.headline ? `What changed — ${s.headline}:` : 'What changed:');
    for (const item of s.items.slice(0, MAX_ITEMS)) out.push(`  • ${item}`);
    if (s.items.length > MAX_ITEMS) out.push(`  • …and ${s.items.length - MAX_ITEMS} more in the full notes.`);
    out.push('');
    if (s.aside) out.push(`Note: ${s.aside.charAt(0).toUpperCase()}${s.aside.slice(1)}.`, '');
  } else {
    out.push('The full list of changes is in the release notes below.', '');
  }
  out.push('Each clinic laptop offers the update the next time the app is open and online.');
  out.push('To install it on a new laptop, download the installer:');
  out.push(`  ${setupUrl}`, '');
  out.push('Full release notes:');
  out.push(`  ${releaseUrl}`, '');
  out.push('—', 'Sent automatically when a new version of Caring Hands is published.');
  return { subject, text: out.join('\n') + '\n' };
}

// RFC 5322 message. The subject is encoded so the dash and any accents survive;
// the body is base64 so no line is ever too long for a mail server.
export function toMessage({ from, to, subject, text, date = new Date() }) {
  const enc = (s) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
  const body = Buffer.from(text.replace(/\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return [
    `From: ${enc('Caring Hands updates')} <${from}>`,
    `To: <${to}>`,
    `Subject: ${enc(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '',
  ].join('\r\n');
}

if (process.argv[1] && process.argv[1].endsWith('release-email.mjs')) {
  const env = process.env;
  for (const k of ['NOTES_FILE', 'VERSION', 'BUILD', 'TAG', 'REPO', 'MAIL_TO', 'OUT_FILE']) {
    if (!env[k]) { console.error(`missing ${k}`); process.exit(1); }
  }
  const notes = fs.readFileSync(env.NOTES_FILE, 'utf8');
  const mail = buildEmail({ version: env.VERSION, build: env.BUILD, tag: env.TAG, repo: env.REPO, notes });
  fs.writeFileSync(env.OUT_FILE, toMessage({ from: env.MAIL_FROM || 'sender@example.invalid', to: env.MAIL_TO, ...mail }));
  console.log(`Subject: ${mail.subject}\n\n${mail.text}`);
}
