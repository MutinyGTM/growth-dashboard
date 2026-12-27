// Beta dashboard (?beta): builds src/beta-signups.json from the Metabase exports.
//
//   npm run ingest-signups                      (reads data/data-queries/)
//   npm run ingest-signups -- path/to/folder    (another folder of split tables)
//   npm run ingest-signups -- path/to/file.csv  (legacy single "master" CSV)
//
// Split-table mode (default) reads the newest file for each table in the folder
// (Metabase appends a timestamp to each filename):
//   user_signups_*                    one row per signup = user + company (work role). Backbone.
//   recorder_install_events_*         one row per recorder install
//   integration_connection_events_*   one row per integration connection (any toolkit)
//   recorder_meeting_events_*         one row per finalized meeting capture
//   email_delivery_events_*           one row per email delivery (send or draft)
//   assets_published_*                (optional) one row per asset publish, since Feb 16 2026.
//                                     Keyed by created_by_user_id only (no company_id) —
//                                     see the pub rule below.
// All event tables carry user_id + company_id, so every milestone is attached to
// the specific signup (user + company) it happened in.
//
// Rules (agreed with Nick, Oct 6 2026):
//   rec  = first recorder install
//   cal  = first google_calendar connection, ANY status (failed/pending count:
//          we only care that they tried to integrate)
//   em   = first gmail connection, ANY status
//   mt   = first finalized meeting capture, any outcome (complete or partial)
//   snd  = first email delivery, action 'send' OR 'create_draft'
//   pub  = first asset publish (published_at_utc, any current_state). The asset
//          export has no company_id, so a user's first publish is attached to
//          that user's latest signup created on or before the publish (or their
//          first signup if all are later). Rows with no created_by_user_id
//          can't be attributed and are skipped.
//   a2   = first [Activation] A2 Reached (recorded 3 meetings; Oct 30, was
//          [Onboarding] A2 Activated) in PostHog (npm run pull-posthog →
//          data/posthog/a2_events.json), as an Eastern day. Matched by user id +
//          workspace, else the user's latest signup on/before that day.
//   Activated (dashboard) = a2 (Nick, Oct 26 2026: "an activated user means
//          they have completed that A2 event", same as PostHog). Was snd OR pub.
//   ret  = first day AFTER the activation (a2) day with any "return" activity
//          (Nick, Oct 6): used credits (_customer_health__all_credit_usage_*,
//          credits_used > 0), created an asset (assets_created_*), published an
//          asset (assets_published_*), or sent/drafted an email. The activation
//          day itself never counts. retVia = what they did that day
//          (c = credits, a = asset, e = email). The dashboard applies the
//          7-day window (ret ≤ activation + 7). Credits are matched to the
//          signup by email + company_id (falls back to email only); assets have
//          no company, so they're attached like pub (latest signup on/before).
//   ints = every integration connected, by toolkit name (blank toolkit →
//          'custom_integration'). Shared (org-wide) connections count for every
//          signup at that company, dated from the later of the connection and
//          the signup.
//   Connections with no connected_at (some pending/failed rows) can't be dated
//   and are skipped; the count is logged.
//
// Only the fields the charts need are kept — names are dropped, and emails +
// user ids are kept ONLY for activated signups (for the activated-users list
// with admin-profile links). NOTE: those emails end up in the committed JSON
// and the deployed bundle.
// Every signup row counts (no internal/test filtering, no dedupe).
import fs from 'node:fs';
import path from 'node:path';
import { readSrcJson } from './lib/read-src.mjs'; // real emails (src/*.json are masked)
import { isExcludedEmail } from './excluded-emails.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const arg = process.argv[2] || 'data/data-queries';
const src = path.resolve(root, arg);
const out = path.join(root, 'src/beta-signups.json');

// Minimal RFC-4180 parser (handles quoted fields with commas / newlines).
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => v !== ''));
}
function readTable(file, required = []) {
  const [header, ...rows] = parseCsv(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const names = header.map((h) => h.trim());
  for (const k of required) if (!names.includes(k)) throw new Error(`${path.basename(file)} missing column: ${k}`);
  return rows.map((r) => Object.fromEntries(names.map((h, i) => [h, (r[i] || '').trim()])));
}

// EASTERN DAYS (Nick, Nov 7 2026: match Kyle's PostHog dashboard / the Sign
// ups metric). Every day this script writes is an America/New_York day.
// Checked Nov 7 against PostHog event times:
//   user_signups.created_at / all_users.created_at = US PACIFIC wall clock
//   connected_at, installed_at, occurred_at, completed_at, *_utc = UTC
//   usage_date (credits) = a plain date, kept as is
const ET_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const parseUtcMs = (v) => Date.parse(String(v).trim().replace(' ', 'T').replace(/(\.\d{3})\d*/, '$1') + (/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? '' : 'Z'));
const laOffsetMs = (utcMs) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second) - Math.floor(utcMs / 1000) * 1000;
};
// Pacific wall-clock string → UTC ms.
const pacificToUtcMs = (v) => { const wall = parseUtcMs(v); return wall - laOffsetMs(wall - laOffsetMs(wall)); };
// UTC timestamp (or ISO with offset) → Eastern day. A plain date stays as is.
const day = (v) => {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(v).trim())) return String(v).trim();
  const t = parseUtcMs(v);
  return Number.isNaN(t) ? String(v).slice(0, 10) : ET_DAY.format(new Date(t));
};
// Pacific wall-clock timestamp (Metabase sign up created_at) → Eastern day.
const sday = (v) => {
  if (!v) return null;
  const t = pacificToUtcMs(v);
  return Number.isNaN(t) ? String(v).slice(0, 10) : ET_DAY.format(new Date(t));
};
const etDayOf = (t) => ET_DAY.format(new Date(t));
const minDay = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
const maxDay = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const key = (userId, companyId) => `${userId}|${companyId}`;

let signups;
let source;
let PH_JOINS = null; // coverage of data/posthog/org_joins.json
let EXPORTED_AT = null; // user_signups export time, from its file name (Nick, Oct 26: "data as of" on the Activation tab)
let PH_A2 = null; // coverage of data/posthog/a2_events.json (Activated = A2)
let PH_A1 = null; // coverage of data/posthog/a1_events.json (A1 activation)
let PH_ONB = null; // coverage of data/posthog/onb_events.json (Completed onboarding)
let HAS_CO_NAME = false; // user_signups export carries company_name
let AMP_EVENTS = null; // coverage of data/amplitude/signup_events.json, if pulled
let INTERNAL_EXCLUDED = 0; // internal signups dropped (INTERNAL_EMAIL_RX)
// Internal / test accounts left out everywhere: @mutinyhq.com (Nick, Oct 7) and
// @gomomentic.com, the Momentic automated-testing account (Nick, Oct 20).
// Nov 30 2026: plus blocked spam/bot domains — list in scripts/excluded-emails.mjs.
const isInternalEmail = isExcludedEmail;
let MEETINGS_FROM = null; // first day in the meeting export (when meeting capture is tracked from)
let EMAILS_FROM = null; // first day in the email delivery export
// First day in each onboarding export (dashboard footer "data coverage", Oct 20).
let RECORDER_FROM = null; // recorder_install_events
let GMAIL_FROM = null; // integration_connection_events, toolkit gmail
let CALENDAR_FROM = null; // integration_connection_events, toolkit google_calendar
let LAST_SIGNUP_AT = null; // newest user_signups created_at (Pacific wall clock) — the Metabase export's cutoff

if (src.endsWith('.csv')) {
  // --- Legacy: one master CSV with first_* columns already computed ---------
  const rows = readTable(src, ['created_at', 'self_selected_role', 'recorder_first_installed_at', 'calendar_first_connected_at', 'email_first_connected_at', 'first_meeting_recorded_at', 'first_email_or_asset_sent_at'])
    .filter((r) => !isInternalEmail(r.email)); // no internal signups
  signups = rows.map((r) => ({
    d: sday(r.created_at),
    role: r.self_selected_role || null,
    co: r.company_id || null,
    rec: day(r.recorder_first_installed_at),
    cal: day(r.calendar_first_connected_at),
    em: day(r.email_first_connected_at),
    mt: day(r.first_meeting_recorded_at),
    snd: day(r.first_email_or_asset_sent_at),
    ...(r.company_id ? {} : { nc: 1 }),
  }));
  source = path.basename(src);
} else {
  // --- Split tables ------------------------------------------------------------
  const files = fs.readdirSync(src).filter((f) => f.endsWith('.csv'));
  const newest = (prefix) => {
    const hits = files.filter((f) => f.startsWith(prefix)).sort();
    if (!hits.length) throw new Error(`No ${prefix}*.csv in ${path.relative(root, src)}`);
    return path.join(src, hits[hits.length - 1]);
  };
  const T = {
    signups: newest('user_signups_'),
    installs: newest('recorder_install_events_'),
    connections: newest('integration_connection_events_'),
    meetings: newest('recorder_meeting_events_'),
    emails: newest('email_delivery_events_'),
  };
  {
    const m = path.basename(T.signups).match(/(\d{4}-\d{2}-\d{2})T(\d{2})_(\d{2})_(\d{2})/);
    if (m) EXPORTED_AT = `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
  }
  const assetFile = files.filter((f) => f.startsWith('assets_published_')).sort().pop();
  // Internal signups are left out everywhere (Nick, Oct 7): any user whose
  // email domain is @mutinyhq.com. Done before anything else, so internal
  // users also don't count as a company's first signup, a paying user, etc.
  const allRows = readTable(T.signups, ['user_id', 'company_id', 'created_at', 'self_selected_role', 'email']);
  const isInternal = (r) => isInternalEmail(r.email);
  const base = allRows.filter((r) => !isInternal(r));
  INTERNAL_EXCLUDED = allRows.length - base.length;
  console.log(`  excluded ${INTERNAL_EXCLUDED} internal + spam signups (scripts/excluded-emails.mjs)`);
  HAS_CO_NAME = base.length > 0 && 'company_name' in base[0];
  // New onboarding backfill (Nick, Oct 23): from Oct 21, 2026 (Eastern day,
  // the new-onboarding launch) the new flow leaves user_signups.company_id
  // blank until the work role exists, so people who created an org looked
  // "never completed". For signup rows on/after that day with no company,
  // take the user's company from all_users.csv. Rows before Oct 21 are left
  // as-is (the never-completed rule stays unchanged historically). No rows are
  // added; a fill is skipped if the user already has a row for that company.
  const FILL_FROM = '2026-10-21';
  // Metabase names the export either all_users*.csv or _customer_health__all_users_*.csv
  // (Dec 27 2026). Newest by the timestamp in the name; an undated file is used only if no dated one exists.
  const allUsersStamp = (f) => (f.match(/\d{4}-\d{2}-\d{2}T[\d_.]+/) || [''])[0];
  const allUsersFile = files.filter((f) => /^(_customer_health__)?all_users/.test(f))
    .sort((x, y) => allUsersStamp(x).localeCompare(allUsersStamp(y))).pop();
  if (allUsersFile) {
    const coByUser = new Map();
    for (const u of readTable(path.join(src, allUsersFile), ['id', 'company_id'])) if (u.company_id) coByUser.set(u.id, u.company_id);
    const pairs = new Set(base.filter((r) => r.company_id).map((r) => key(r.user_id, r.company_id)));
    let filled = 0;
    for (const r of base) {
      if (r.company_id || sday(r.created_at) < FILL_FROM) continue;
      const co = coByUser.get(r.user_id);
      if (!co || pairs.has(key(r.user_id, co))) continue;
      r.company_id = co; r.coFilled = 'u'; pairs.add(key(r.user_id, co)); filled += 1;
    }
    T.allUsers = path.join(src, allUsersFile);
    console.log(`  filled company for ${filled} signups since ${FILL_FROM} from ${allUsersFile}`);
  } else {
    console.log(`  no all_users*.csv — signups since ${FILL_FROM} with no company stay "never completed"`);
  }
  // PostHog org creations Metabase has no row for (Nick, Oct 23). E.g. a new
  // user who joins one workspace by domain match, then creates their own: the
  // new flow wrote no user_signups row for the workspace they created. From
  // src/beta-posthog.json (npm run pull-posthog), every [Activation]
  // Organization Created (user + workspace id) on/after FILL_FROM:
  //   1. the user's still-blank row since FILL_FROM gets that workspace, else
  //   2. a new signup row is added (created_at = the event, Pacific).
  // Only up to the newest user_signups row, so PostHog never runs ahead of the
  // Metabase export. Rows marked cf: 'u' (all_users) / 'p' (PostHog).
  const phFile = path.join(root, 'src/beta-posthog.json');
  const signupCutoff = base.reduce((m, r) => (r.created_at > m ? r.created_at : m), '');
  LAST_SIGNUP_AT = signupCutoff || null;
  if (fs.existsSync(phFile)) {
    const ph = readSrcJson(phFile);
    const ptFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    const toPT = (iso) => { const p = Object.fromEntries(ptFmt.formatToParts(new Date(iso)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000`; };
    const pairs = new Set(base.filter((r) => r.company_id).map((r) => key(r.user_id, r.company_id)));
    let phFilled = 0; let phAdded = 0; let noOrgs = 0;
    for (const c of ph.creators || []) {
      if (!c.uid || isInternalEmail(c.email)) continue;
      if (!c.orgs) { noOrgs += 1; continue; }
      for (const o of c.orgs) {
        const at = toPT(o.utc);
        if (!o.co || sday(at) < FILL_FROM || at > signupCutoff || pairs.has(key(c.uid, o.co))) continue;
        const blank = base.find((r) => r.user_id === c.uid && !r.company_id && sday(r.created_at) >= FILL_FROM);
        if (blank) { blank.company_id = o.co; blank.coFilled = 'p'; phFilled += 1; } else {
          base.push({ user_id: c.uid, company_id: o.co, created_at: at, email: c.email, self_selected_role: '', work_role_id: '', coFilled: 'p' });
          phAdded += 1;
        }
        pairs.add(key(c.uid, o.co));
      }
    }
    console.log(`  PostHog org creations: filled ${phFilled} blank rows, added ${phAdded} missing signup rows (up to ${signupCutoff})${noOrgs ? ` — ${noOrgs} creators have no workspace ids; re-run npm run pull-posthog` : ''}`);
  }
  const installs = readTable(T.installs, ['user_id', 'company_id', 'installed_at']);
  const connections = readTable(T.connections, ['user_id', 'company_id', 'toolkit', 'connection_scope', 'connected_at']);
  const meetings = readTable(T.meetings, ['user_id', 'company_id', 'occurred_at']);
  const emails = readTable(T.emails, ['user_id', 'company_id', 'action', 'completed_at']);

  // First date per signup (user + company) for a list of events.
  const firstBy = (rows, tsCol, keep = () => true) => {
    const m = new Map();
    for (const r of rows) {
      if (!keep(r) || !r[tsCol]) continue;
      const k = key(r.user_id, r.company_id);
      m.set(k, minDay(m.get(k), day(r[tsCol])));
    }
    return m;
  };
  const REC = firstBy(installs, 'installed_at');
  const CAL = firstBy(connections, 'connected_at', (r) => r.toolkit === 'google_calendar');
  const EM = firstBy(connections, 'connected_at', (r) => r.toolkit === 'gmail');
  const MT = firstBy(meetings, 'occurred_at');
  for (const r of meetings) { const d = day(r.occurred_at); if (d && (!MEETINGS_FROM || d < MEETINGS_FROM)) MEETINGS_FROM = d; }
  const SND = firstBy(emails, 'completed_at', (r) => r.action === 'send' || r.action === 'create_draft');
  for (const r of emails) { const d = day(r.completed_at); if (d && (!EMAILS_FROM || d < EMAILS_FROM)) EMAILS_FROM = d; }
  for (const r of installs) RECORDER_FROM = minDay(RECORDER_FROM, day(r.installed_at));
  for (const r of connections) {
    if (r.toolkit === 'gmail') GMAIL_FROM = minDay(GMAIL_FROM, day(r.connected_at));
    if (r.toolkit === 'google_calendar') CALENDAR_FROM = minDay(CALENDAR_FROM, day(r.connected_at));
  }

  // A user-level event (no company) is attached to that user's latest signup
  // created on or before the event day (or their first signup if all are later).
  const signupsByUser = new Map();
  for (const r of base) (signupsByUser.get(r.user_id) || signupsByUser.set(r.user_id, []).get(r.user_id)).push(r);
  for (const list of signupsByUser.values()) list.sort((a, b) => a.created_at.localeCompare(b.created_at));
  const signupKeyFor = (uid, d) => {
    const list = signupsByUser.get(uid);
    if (!list?.length) return null;
    const before = list.filter((r) => sday(r.created_at) <= d);
    const target = before.length ? before[before.length - 1] : list[0];
    return key(target.user_id, target.company_id);
  };

  // Return activity per signup: key -> Map(day -> Set of c|a|e).
  const ACTIVITY = new Map();
  const addAct = (k, d, type) => {
    if (!k || !d) return;
    const m = ACTIVITY.get(k) || ACTIVITY.set(k, new Map()).get(k);
    (m.get(d) || m.set(d, new Set()).get(d)).add(type);
  };
  for (const r of emails) {
    if ((r.action === 'send' || r.action === 'create_draft') && r.completed_at) addAct(key(r.user_id, r.company_id), day(r.completed_at), 'e');
  }

  // First asset publish per USER, then attached to one of that user's signups.
  const PUB = new Map(); // signup key -> day
  let unattributedPublishes = 0;
  if (assetFile) {
    const assets = readTable(path.join(src, assetFile), ['created_by_user_id', 'published_at_utc']);
    const firstPubByUser = new Map();
    for (const r of assets) {
      if (!r.published_at_utc) continue;
      if (!r.created_by_user_id) { unattributedPublishes += 1; continue; }
      const d = day(r.published_at_utc);
      firstPubByUser.set(r.created_by_user_id, minDay(firstPubByUser.get(r.created_by_user_id), d));
      addAct(signupKeyFor(r.created_by_user_id, d), d, 'a');
    }
    for (const [uid, d] of firstPubByUser) {
      const k = signupKeyFor(uid, d);
      if (k) PUB.set(k, d);
    }
    T.assets = path.join(src, assetFile);
  } else {
    console.log('  no assets_published_*.csv — activation = email only');
  }

  // Assets created (return activity only).
  const createdFile = files.filter((f) => f.startsWith('assets_created_')).sort().pop();
  if (createdFile) {
    const created = readTable(path.join(src, createdFile), ['created_by_user_id', 'created_at_utc']);
    for (const r of created) {
      if (!r.created_by_user_id || !r.created_at_utc) continue;
      const d = day(r.created_at_utc);
      addAct(signupKeyFor(r.created_by_user_id, d), d, 'a');
    }
    T.assetsCreated = path.join(src, createdFile);
  } else {
    console.log('  no assets_created_*.csv — return activity excludes asset creation');
  }

  // Credit usage by user + day (return activity only). Keyed by email +
  // company_id; if that pair isn't a signup, fall back to the user by email.
  const creditFile = files.filter((f) => f.startsWith('_customer_health__all_credit_usage')).sort().pop();
  let unmatchedCredits = 0;
  if (creditFile) {
    const credits = readTable(path.join(src, creditFile), ['email', 'company_id', 'usage_date', 'credits_used']);
    const byEmailCo = new Map();
    const uidByEmail = new Map();
    for (const r of base) {
      if (!r.email) continue;
      const e = r.email.toLowerCase();
      byEmailCo.set(`${e}|${r.company_id}`, key(r.user_id, r.company_id));
      if (!uidByEmail.has(e)) uidByEmail.set(e, r.user_id);
    }
    for (const r of credits) {
      if (!(Number(r.credits_used) > 0) || !r.usage_date) continue;
      const e = r.email.toLowerCase();
      const d = day(r.usage_date);
      const k = byEmailCo.get(`${e}|${r.company_id}`) || (uidByEmail.has(e) ? signupKeyFor(uidByEmail.get(e), d) : null);
      if (k) addAct(k, d, 'c'); else unmatchedCredits += 1;
    }
    T.credits = path.join(src, creditFile);
  } else {
    console.log('  no _customer_health__all_credit_usage_*.csv — return activity excludes credits');
  }

  // Integrations by toolkit: personal per signup, shared per company.
  const toolkitOf = (r) => r.toolkit || 'custom_integration';
  const personal = new Map(); // signup key -> { toolkit: day }
  const shared = new Map(); // company_id -> { toolkit: day }
  let undated = 0;
  for (const r of connections) {
    if (!r.connected_at) { undated += 1; continue; }
    const tk = toolkitOf(r);
    const d = day(r.connected_at);
    if (r.connection_scope === 'shared') {
      const o = shared.get(r.company_id) || {};
      o[tk] = minDay(o[tk], d);
      shared.set(r.company_id, o);
    } else {
      const k = key(r.user_id, r.company_id);
      const o = personal.get(k) || {};
      o[tk] = minDay(o[tk], d);
      personal.set(k, o);
    }
  }

  // Creator of each company = its earliest signup row (by created_at). Every
  // later signup on that company "joined an existing company" (invited or not).
  const creatorRow = new Map(); // company_id -> row
  for (const r of base) {
    if (!r.company_id) continue;
    const cur = creatorRow.get(r.company_id);
    if (!cur || r.created_at < cur.created_at) creatorRow.set(r.company_id, r);
  }

  // Per-person Amplitude events (npm run pull-amp-events): attach each Company
  // Setup Complete (with its "How did you hear about us?" answer) and each
  // accepted invite to the user's signup row closest in time (Amplitude
  // user_id = Metabase user id; a user can have several company signups).
  // How each joiner joined (Nick, Oct 21): PostHog [Activation] Organization
  // Joined join_type, from npm run pull-posthog → data/posthog/org_joins.json.
  // Keyed user_id + company_id (PostHog distinct_id = Metabase user id).
  const joinsFile = path.join(root, 'data/posthog/org_joins.json');
  const JOIN_TYPE = new Map(); // `${user_id}|${company_id}` -> 'i' | 'd'
  if (fs.existsSync(joinsFile)) {
    const pj = JSON.parse(fs.readFileSync(joinsFile, 'utf8'));
    for (const j of pj.joins || []) JOIN_TYPE.set(`${j.uid}|${j.co}`, j.jt);
    PH_JOINS = { firstDay: pj.firstDay, lastDay: pj.lastDay, pulledAt: pj.pulledAt || null };
  }

  // Activated = PostHog [Activation] A2 Reached (Nick, Oct 26; event swapped Oct 30). PostHog
  // timestamps are UTC; signup days here are Eastern, so convert.
  const a2File = path.join(root, 'data/posthog/a2_events.json');
  const A2 = new Map(); // signup key -> Eastern day
  if (fs.existsSync(a2File)) {
    const pa = JSON.parse(fs.readFileSync(a2File, 'utf8'));
    const ptDay = etDayOf; // Eastern since Nov 7 (name kept)
    const keys = new Set(base.map((r) => key(r.user_id, r.company_id)));
    let unmatched = 0;
    for (const e of pa.a2 || []) {
      const d = ptDay(e.t);
      const k = e.co && keys.has(key(e.uid, e.co)) ? key(e.uid, e.co) : signupKeyFor(e.uid, d);
      if (!k) { unmatched += 1; continue; }
      A2.set(k, minDay(A2.get(k), d));
    }
    PH_A2 = { event: pa.event || '[Activation] A2 Reached', fromUtc: pa.fromUtc || null, pulledAt: pa.pulledAt || null, rows: (pa.a2 || []).length };
    console.log(`  PostHog A2 activated: ${(pa.a2 || []).length} rows → ${A2.size} signups${unmatched ? ` (${unmatched} not in user_signups)` : ''}`);
  } else {
    console.log('  no data/posthog/a2_events.json — nobody is activated (run npm run pull-posthog)');
  }

  // A1 activation = PostHog [Activation] A1 Reached = created 3 threads (Nick,
  // Oct 30; was A1 Magic Moment OR First Action Completed), same matching as A2.
  const a1File = path.join(root, 'data/posthog/a1_events.json');
  const A1 = new Map(); // signup key -> Eastern day
  if (fs.existsSync(a1File)) {
    const pa = JSON.parse(fs.readFileSync(a1File, 'utf8'));
    const ptDay = etDayOf; // Eastern since Nov 7 (name kept)
    const keys = new Set(base.map((r) => key(r.user_id, r.company_id)));
    let unmatched = 0;
    for (const e of pa.a1 || []) {
      const d = ptDay(e.t);
      const k = e.co && keys.has(key(e.uid, e.co)) ? key(e.uid, e.co) : signupKeyFor(e.uid, d);
      if (!k) { unmatched += 1; continue; }
      A1.set(k, minDay(A1.get(k), d));
    }
    PH_A1 = { fromUtc: pa.fromUtc || null, pulledAt: pa.pulledAt || null, rows: (pa.a1 || []).length };
    console.log(`  PostHog A1: ${(pa.a1 || []).length} rows → ${A1.size} signups${unmatched ? ` (${unmatched} not in user_signups)` : ''}`);
  } else {
    console.log('  no data/posthog/a1_events.json — nobody reached A1 (run npm run pull-posthog)');
  }

  // Completed onboarding = PostHog Gmail + Calendar + Recorder signed in (Nick,
  // Oct 26; same events as the New onboarding card). Same matching as A2.
  const onbFile = path.join(root, 'data/posthog/onb_events.json');
  const ONB = { em: new Map(), cal: new Map(), rec: new Map(), perms: new Map() }; // step -> signup key -> Eastern day (perms = all 3 recorder permissions, funnel only)
  if (fs.existsSync(onbFile)) {
    const po = JSON.parse(fs.readFileSync(onbFile, 'utf8'));
    const ptDay = etDayOf; // Eastern since Nov 7 (name kept)
    const keys = new Set(base.map((r) => key(r.user_id, r.company_id)));
    let unmatched = 0;
    for (const e of po.steps || []) {
      if (!ONB[e.k]) continue;
      const d = ptDay(e.t);
      const k = e.co && keys.has(key(e.uid, e.co)) ? key(e.uid, e.co) : signupKeyFor(e.uid, d);
      if (!k) { unmatched += 1; continue; }
      ONB[e.k].set(k, minDay(ONB[e.k].get(k), d));
    }
    const pd = (t) => (t ? ptDay(t) : null);
    PH_ONB = { fromUtc: po.fromUtc || null, pulledAt: po.pulledAt || null, first: { em: pd(po.first?.em), cal: pd(po.first?.cal), rec: pd(po.first?.rec) } };
    console.log(`  PostHog onboarding steps: gmail ${ONB.em.size}, calendar ${ONB.cal.size}, recorder ${ONB.rec.size} signups${unmatched ? ` (${unmatched} rows not in user_signups)` : ''}`);
  } else {
    console.log('  no data/posthog/onb_events.json — nobody has completed onboarding (run npm run pull-posthog)');
  }

  // Per-person "How did you hear about us?" answer + accepted invites.
  // Dec 15 2026 (Nick): Amplitude's Export API kept failing ("fetch failed"),
  // so from Oct 21 2026 (PostHog's signup pull start) these come from PostHog
  // (data/posthog/signup_events.json, k 'csc' with v = referral_source, k 'inv'),
  // same events, same user ids. Before Oct 21 the frozen Amplitude cache
  // (data/amplitude/signup_events.json) is still used — that history doesn't change.
  // Oct 21–Dec 9 check: 234 vs 229 creators with an answer, 80 vs 86 invites.
  const ampFile = path.join(root, 'data/amplitude/signup_events.json');
  const phEvFile = path.join(root, 'data/posthog/signup_events.json');
  const PH_REF_FROM_UTC = '2026-10-21T07:00:00Z';
  const AMP_MATCH_DAYS = 3;
  const evByRow = new Map(); // row -> { ref, csc, inv }
  if (fs.existsSync(ampFile) || fs.existsSync(phEvFile)) {
    const amp = fs.existsSync(ampFile) ? JSON.parse(fs.readFileSync(ampFile, 'utf8')) : { days: {} };
    const phEv = fs.existsSync(phEvFile) ? JSON.parse(fs.readFileSync(phEvFile, 'utf8')) : null;
    const cut = Date.parse(PH_REF_FROM_UTC);
    const rowsByUid = new Map();
    for (const r of base) (rowsByUid.get(r.user_id) || rowsByUid.set(r.user_id, []).get(r.user_id)).push(r);
    const ms = (v) => Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? '' : 'Z'));
    // Metabase timestamps are US Pacific wall-clock time (Amplitude's are UTC):
    // matched events sit ~7h (PDT) / 8h (PST) after the signup. Convert first.
    const pacificToUtc = pacificToUtcMs;
    // Which signup row an event belongs to (Nick's Oct 7 test, vince@rdy.vc:
    // his answer landed on the company he JOINED, so he showed twice). A
    // Company Setup Complete belongs to a company the user CREATED (first
    // signup on it); an accepted invite to one they JOINED. Prefer those rows,
    // then the closest in time.
    const attach = (uid, t, kind, fn) => {
      const rows = rowsByUid.get(uid);
      if (!rows) return false;
      const et = ms(t);
      const fits = (r) => {
        const isCreator = r.company_id && creatorRow.get(r.company_id) === r;
        return kind === 'csc' ? isCreator : kind === 'inv' ? Boolean(r.company_id) && !isCreator : true;
      };
      let best = null;
      let bestScore = Infinity;
      for (const r of rows) {
        const gap = Math.abs(et - pacificToUtc(r.created_at));
        if (gap > AMP_MATCH_DAYS * 86400000) continue;
        const score = (fits(r) ? 0 : 1e15) + gap; // role fit first, then time
        if (score < bestScore) { best = r; bestScore = score; }
      }
      if (!best) return false;
      fn(evByRow.get(best) || evByRow.set(best, {}).get(best));
      return true;
    };
    const cleanRef = (v) => { const t = v == null ? '' : String(v).trim(); return t && t !== '(none)' && t !== 'null' ? t : null; };
    const evs = []; // { k: 'csc' | 'inv', uid, t, ref }
    const days = Object.keys(amp.days || {}).sort();
    for (const d of days) {
      for (const e of amp.days[d].csc || []) if (!phEv || ms(e.t) < cut) evs.push({ k: 'csc', uid: e.uid, t: e.t, ref: cleanRef(e.ref), src: 'amp' });
      for (const e of amp.days[d].inv || []) if (!phEv || ms(e.t) < cut) evs.push({ k: 'inv', uid: e.uid, t: e.t, src: 'amp' });
    }
    let phLast = null;
    if (phEv) {
      for (const e of phEv.events || []) {
        if ((e.k !== 'csc' && e.k !== 'inv') || !e.uid || ms(e.t) < cut) continue;
        evs.push({ k: e.k, uid: e.uid, t: e.t, ref: e.k === 'csc' ? cleanRef(e.v) : null, src: 'ph' });
      }
      // Full days only: covered through the Eastern day before the pull ran.
      if (phEv.pulledAt) { const d = new Date(`${etDayOf(phEv.pulledAt)}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); phLast = d.toISOString().slice(0, 10); }
    }
    const n = { amp: { csc: 0, cscHit: 0, inv: 0, invHit: 0 }, ph: { csc: 0, cscHit: 0, inv: 0, invHit: 0 } };
    for (const e of evs) {
      const c = n[e.src];
      if (e.k === 'csc') { c.csc += 1; if (attach(e.uid, e.t, 'csc', (o) => { o.csc = 1; if (e.ref) o.ref = e.ref; })) c.cscHit += 1; }
      else { c.inv += 1; if (attach(e.uid, e.t, 'inv', (o) => { o.inv = 1; })) c.invHit += 1; }
    }
    const firstDay = days[0] || (phEv ? '2026-10-21' : null);
    const lastDay = phLast || days[days.length - 1] || null;
    AMP_EVENTS = { firstDay, lastDay, pulledAt: phEv?.pulledAt || amp.pulledAt || null, source: phEv ? 'amplitude <2026-10-21, posthog from 2026-10-21' : 'amplitude' };
    console.log(`  Per-person answers/invites ${firstDay} → ${lastDay}: Amplitude (before Oct 21) matched ${n.amp.cscHit}/${n.amp.csc} company setups, ${n.amp.invHit}/${n.amp.inv} invites; PostHog (from Oct 21) matched ${n.ph.cscHit}/${n.ph.csc} company setups, ${n.ph.invHit}/${n.ph.inv} invites`);
  }

  signups = base.map((r) => {
    const k = key(r.user_id, r.company_id);
    const d = sday(r.created_at);
    const ints = { ...(personal.get(k) || {}) };
    for (const [tk, cd] of Object.entries((r.company_id && shared.get(r.company_id)) || {})) {
      ints[tk] = minDay(ints[tk], maxDay(cd, d)); // inherited from the day both exist
    }
    const s = {
      d,
      role: r.self_selected_role || null,
      co: r.company_id || null,
      rec: REC.get(k) || null,
      cal: CAL.get(k) || null,
      em: EM.get(k) || null,
      mt: MT.get(k) || null,
      snd: SND.get(k) || null,
      pub: PUB.get(k) || null,
    };
    if (A2.has(k)) s.a2 = A2.get(k); // Activated (Nick, Oct 26)
    if (A1.has(k)) s.a1 = A1.get(k); // A1 activation (Nick, Oct 26)
    // Completed onboarding steps, PostHog (Nick, Oct 26)
    if (ONB.em.has(k)) s.phEm = ONB.em.get(k);
    if (ONB.cal.has(k)) s.phCal = ONB.cal.get(k);
    if (ONB.rec.has(k)) s.phRec = ONB.rec.get(k);
    if (ONB.perms.has(k)) s.phPerms = ONB.perms.get(k);
    if (Object.keys(ints).length) s.ints = ints;
    // No company name = never finished onboarding (no workspace, or a workspace
    // that was never named). Used to split the "No answer" row of the
    // self-reported channel table. Uses the optional company_name column when
    // the user_signups export has it; otherwise only "no company at all".
    // (Rows whose company was filled from all_users have no company_name to check.)
    if (r.coFilled) s.cf = r.coFilled; // company filled from all_users ('u') or PostHog ('p')
    if (!r.company_id || (HAS_CO_NAME && !r.company_name && !r.coFilled)) s.nc = 1;
    // Joined an existing company = the company already had an earlier signup
    // (Nick, Oct 7: covers accepted invites AND joiners with no invite event).
    else if (creatorRow.get(r.company_id) !== r) s.jx = 1;
    // How they joined (PostHog): jt = 'i' invite, 'd' domain match. Joiners only.
    if (s.jx && JOIN_TYPE.has(`${r.user_id}|${r.company_id}`)) s.jt = JOIN_TYPE.get(`${r.user_id}|${r.company_id}`);
    // Per-person Amplitude: the signup's own answer + whether they accepted an invite.
    const amp = evByRow.get(r);
    if (amp?.ref) s.ref = amp.ref;
    if (amp?.csc) s.csc = 1;
    if (amp?.inv) s.inv = 1;
    // First return activity after the activation day (any distance; the
    // dashboard applies the 7-day window).
    const act = s.a2; // activation day = A2 (Nick, Oct 26)
    if (act && ACTIVITY.has(k)) {
      let best = null;
      for (const d of ACTIVITY.get(k).keys()) if (d > act && (!best || d < best)) best = d;
      if (best) { s.ret = best; s.retVia = [...ACTIVITY.get(k).get(best)].sort().join(''); }
    }
    // Activated signups keep their user id + email so the dashboard's
    // "activated users" list can show who they are and link to the admin
    // profile (Nick, Oct 6). Nobody else's email is kept.
    // Same for signups that did any onboarding step (recorder, calendar, email),
    // so the per-step "who did it" lists can name them.
    // And "Never completed" signups since Feb 16 (signup counts start then),
    // for the clickable row in the channel table (Nick, Oct 7).
    // ... and "Other" (created a company but no answer / invite in Amplitude),
    // the channel table's other clickable row (Nick, Oct 7).
    const otherRow = !s.nc && !s.jx && !s.ref && !s.inv && AMP_EVENTS;
    // ... and every signup since Sep 7, 2026, the activation funnel's cohort
    // (its modal lists everyone at each stage — Nick, Oct 20).
    if (s.a2 || s.a1 || s.phEm || s.phCal || s.phRec || s.snd || s.pub || s.rec || s.cal || s.em || ((s.nc || otherRow) && d >= '2026-02-16') || d >= '2026-09-07') {
      s.uid = r.user_id;
      if (r.email) s.email = r.email;
    }
    return s;
  });
  source = `${path.relative(root, src)}/ (${Object.values(T).map((f) => path.basename(f).replace(/_\d{4}-\d{2}-\d{2}T.*$/, '')).join(', ')})`;
  if (undated) console.log(`  skipped ${undated} integration connections with no connected_at (can't be dated)`);
  if (unattributedPublishes) console.log(`  skipped ${unattributedPublishes} asset publishes with no created_by_user_id (can't be attributed)`);
  if (unmatchedCredits) console.log(`  skipped ${unmatchedCredits} credit-usage rows whose email isn't in user_signups`);
}

signups = signups.filter((s) => s.d).sort((a, b) => a.d.localeCompare(b.d));
const json = {
  pulledAt: new Date().toISOString(),
  source,
  firstDate: signups[0]?.d,
  lastDate: signups[signups.length - 1]?.d,
  hasCompanyName: HAS_CO_NAME,
  ampEvents: AMP_EVENTS,
  phJoins: PH_JOINS,
  exportedAt: EXPORTED_AT,
  phA2: PH_A2,
  phA1: PH_A1,
  phOnb: PH_ONB,
  internalExcluded: INTERNAL_EXCLUDED,
  meetingsFrom: MEETINGS_FROM,
  emailsFrom: EMAILS_FROM,
  recorderFrom: RECORDER_FROM,
  gmailFrom: GMAIL_FROM,
  calendarFrom: CALENDAR_FROM,
  lastSignupAt: LAST_SIGNUP_AT,
  signups,
};
fs.writeFileSync(out, JSON.stringify(json));

// --- Credits (Nick, Oct 7): monthly credit usage per company + each company's
// current credit allowance, for the "monthly credits used" chart under the
// retention heat map. Written to src/beta-credits.json (no names/emails).
// Only companies that buy credits (business / enterprise / trial plan, or an
// add-on pack) are kept, to keep the file small.
{
  const qdir = src.endsWith('.csv') ? path.join(root, 'data/data-queries') : src;
  const qfiles = fs.existsSync(qdir) ? fs.readdirSync(qdir).filter((f) => f.endsWith('.csv')) : [];
  const usageFile = qfiles.filter((f) => f.startsWith('_customer_health__all_credit_usage')).sort().pop();
  const allowFile = qfiles.filter((f) => f.startsWith('_customer_health__credit_allowance')).sort().pop();
  const creditsOut = path.join(root, 'src/beta-credits.json');
  if (usageFile && allowFile) {
    const allowance = {};
    // Every company that has ever paid through Stripe (src/beta-paying.json) is
    // kept too — otherwise companies that later churned (now on the free plan,
    // no add-on pack) lose their usage history and their past cycles read 0%.
    const stripeCos = new Set();
    try {
      for (const c of JSON.parse(fs.readFileSync(path.join(root, 'src/beta-paying.json'), 'utf8')).customers || []) if (c.co) stripeCos.add(c.co);
    } catch { /* no Stripe pull yet */ }
    for (const r of readTable(path.join(qdir, allowFile), ['company_id', 'plan', 'active_allowance', 'addon_pack'])) {
      const keep = ['business', 'enterprise', 'trial'].includes(r.plan) || Number(r.addon_pack) > 0 || stripeCos.has(r.company_id);
      if (!r.company_id || !keep) continue;
      // n = company name, for the credits details modal (company names only, no people).
      allowance[r.company_id] = {
        a: Number(r.active_allowance) || 0, plan: r.plan, n: r.company || null,
        // Today's snapshot, for QA in the details modal.
        u30: r.used_last_30d === '' ? null : Number(r.used_last_30d),
        pctNow: r.pct_allowance_used === '' ? null : Number(r.pct_allowance_used),
        exp: r.next_expiry || null,
        man: r.manual_adjustment === '' ? null : Number(r.manual_adjustment), // one-off manual credits (in the allowance)
        rew: r.reward_bonus === '' ? null : Number(r.reward_bonus),
      };
    }
    // Stripe companies missing from the allowance export (e.g. deleted
    // workspaces) still keep their usage; no allowance today (a: 0).
    for (const co of stripeCos) if (!allowance[co]) allowance[co] = { a: 0, plan: null, n: null, missingFromAllowanceExport: true };
    const usage = {};
    const daily = {};
    let lastDay = null;
    for (const r of readTable(path.join(qdir, usageFile), ['company_id', 'usage_date', 'credits_used'])) {
      if (isInternalEmail(r.email)) continue; // internal / test users' usage doesn't count (Nick, Oct 7; Momentic Oct 20)
      const d = day(r.usage_date);
      if (d && (!lastDay || d > lastDay)) lastDay = d;
      if (!allowance[r.company_id] || !d) continue;
      if (!allowance[r.company_id].n && r.company_name) allowance[r.company_id].n = r.company_name;
      const m = d.slice(0, 7);
      const u = usage[r.company_id] || (usage[r.company_id] = {});
      u[m] = Math.round(((u[m] || 0) + (Number(r.credits_used) || 0)) * 100) / 100;
      // Daily too, so usage can be summed per billing cycle (cycle-based charts).
      const dd = daily[r.company_id] || (daily[r.company_id] = {});
      dd[d] = Math.round(((dd[d] || 0) + (Number(r.credits_used) || 0)) * 100) / 100;
    }
    for (const dd of Object.values(daily)) for (const k of Object.keys(dd)) if (!dd[k]) delete dd[k];
    const usageFirstDay = Object.values(daily).flatMap((dd) => Object.keys(dd)).sort()[0] || null;
    fs.writeFileSync(creditsOut, JSON.stringify({ pulledAt: new Date().toISOString(), usageFile, allowanceFile: allowFile, usageFirstDay, usageLastDay: lastDay, allowance, usage, daily }));
    console.log(`beta-credits: ${Object.keys(allowance).length} companies with an allowance, usage through ${lastDay} → ${path.relative(root, creditsOut)}`);
  } else if (!fs.existsSync(creditsOut)) {
    fs.writeFileSync(creditsOut, JSON.stringify({ pulledAt: null, allowance: {}, usage: {} }));
    console.log('  no credit usage / allowance CSVs — wrote an empty src/beta-credits.json');
  }
}
const n = (k) => signups.filter((s) => s[k]).length;
console.log(`beta-signups: ${signups.length} signups ${json.firstDate} → ${json.lastDate} · rec ${n('rec')} cal ${n('cal')} em ${n('em')} mt ${n('mt')} snd ${n('snd')} pub ${n('pub')} a2 ${n('a2')} a1 ${n('a1')} phEm ${n('phEm')} phCal ${n('phCal')} phRec ${n('phRec')} phPerms ${n('phPerms')} ret ${n('ret')} ints ${n('ints')} → ${path.relative(root, out)}`);
