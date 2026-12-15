#!/usr/bin/env node
// Pulls live GA4, Amplitude, and HubSpot data into src/data.json. The
// dashboard imports that JSON at build time — no runtime API calls.
//
// Local development:
//   cp .env.example .env.local && edit .env.local
//   npm run pull-data
//
// CI (GitHub Actions): set the same env vars as repo Secrets.
//
// Dry-run / offline: node scripts/pull-data.mjs --input data/sample.json

import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readXlsx } from './lib/xlsx-lite.mjs';
import { SPAM_DOMAINS } from './excluded-emails.mjs'; // blocked bot sign-up domains (Nov 30 2026)

// --- Tiny inline dotenv loader (no extra dep) ------------------------------
if (existsSync('.env.local')) {
  for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

// --- Config ----------------------------------------------------------------
const GA4_CSV_DIR    = process.env.GA4_CSV_DIR || 'data';
const HUBSPOT_TOKEN  = process.env.HUBSPOT_PRIVATE_APP_TOKEN;
const AMP_KEY        = process.env.AMPLITUDE_API_KEY;
const AMP_SECRET     = process.env.AMPLITUDE_SECRET;
// Window covers BOTH the YTD-view need (Jan 1 of the current year → today)
// AND the "vs prior 30d" delta need (60 days back, Monday-aligned). Pulls
// whichever is earlier so both views have data. In practice, after a couple
// months into the year, Jan 1 is always earlier than the 60-day floor.
//
// Override via WINDOW_START / WINDOW_END for backfill or QA.
function isoMinus60() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 60);
  return d.toISOString().slice(0, 10);
}
function isoYearStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), 0, 1)).toISOString().slice(0, 10);
}
function mondayOfISO(isoDate) {
  // isoDate: 'YYYY-MM-DD'. Returns the Mon of the Mon-Sun week containing it.
  const d = new Date(isoDate + 'T00:00:00Z');
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const delta = dow === 0 ? -6 : 1 - dow;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
const _defaultWindowStart = (() => {
  const minus60Mon = mondayOfISO(isoMinus60());
  const yearStart  = isoYearStart();
  return minus60Mon < yearStart ? minus60Mon : yearStart;
})();
const WINDOW_START   = process.env.WINDOW_START || _defaultWindowStart;
const WINDOW_END     = process.env.WINDOW_END   || new Date().toISOString().slice(0, 10);
const OUT_PATH       = 'src/data.json';

// --input <file> reads from a local JSON instead of hitting the network.
const inputIdx  = process.argv.indexOf('--input');
const inputPath = inputIdx >= 0 ? process.argv[inputIdx + 1] : null;

// --ga4-only re-reads the GA4 master feed (data/master-feed.xlsx) into
// src/data.json's ga4 block and leaves every other source untouched.
const ga4Only = process.argv.includes('--ga4-only');

const log = (...a) => console.log('[pull-data]', ...a);
const err = (...a) => console.error('[pull-data]', ...a);

// ===========================================================================
// GA4 — manual CSV ingest from data/. Workflow: export the three free-form
// reports from GA4, drop the CSVs into data/. Filenames don't matter —
// the script identifies each report by filename pattern OR by sniffing the
// header row, whichever matches first. The most recent file per report
// (by mtime) wins.
//
// Report identification:
//   File 1 — daily Date + metrics, no channel column
//   File 2 — Date + channel + source/medium, only "Event count" metric
//   File 3 — Date + channel + source/medium + Event count + Engaged sessions
//            + Sessions + Total users
// ===========================================================================
const DATE_RX = /^\d{8}$/;

const FILENAME_PATTERNS = {
  file1: /engaged_sessions_by_date/i,
  file2: /signup_events_by_channel/i,
  file3: /all_engaged_sessions_by_channel/i,
};

// Sniff a CSV's header row to classify which GA4 report it is. Returns
// 'file1' | 'file2' | 'file3' | null. Case-insensitive on column names so
// a future GA4 capitalization tweak doesn't break things.
//
// We accept either the stock "Session default channel group" or our custom
// "Session Mutiny - With AI Referrals" channel group dimension. The Mutiny
// custom group is the same as default but adds an "AI Referrals" bucket
// (chatgpt.com / claude.ai / perplexity.ai / gemini / etc).
function sniffGA4Report(filepath) {
  const lines = readFileSync(filepath, 'utf8').split('\n');
  let headerCells = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const cells = t.split(',').map((c) => c.trim().toLowerCase());
    if (cells[0] === 'date') { headerCells = cells; break; }
  }
  if (!headerCells) return null;

  // Files 4 / 5 (Apps Script, Oct 2026) have no channel column either, so they
  // must be caught BEFORE the file1 fallback or they'd be read as File 1.
  if (headerCells.includes('highintentengagedsessions')) return 'file4'; // date, highIntentEngagedSessions
  if (headerCells.includes('pagepath')) return 'file5';                  // date, pagePath, engagedSessions

  const hasChannel =
    headerCells.includes('session default channel group') ||
    headerCells.includes('session mutiny - with ai referrals') ||
    headerCells.includes('sessionprimarychannelgroup');  // GA4 Data API field name (Apps Script export)
  const hasEngaged =
    headerCells.includes('engaged sessions') ||
    headerCells.includes('engagedsessions');

  if (!hasChannel) return 'file1';      // Date + metrics only, no channel
  if (!hasEngaged) return 'file2';      // Date + channel, eventCount only
  return 'file3';                        // Date + channel + full metric set
}

// Walk data/, classify each CSV by filename pattern first, content sniff
// second. Pick the most recent file (by mtime) per report category.
function findGA4Files() {
  const result = { file1: null, file2: null, file3: null, file4: null, file5: null, unknown: [], log: [] };
  if (!existsSync(GA4_CSV_DIR)) return result;

  const allCsvs = readdirSync(GA4_CSV_DIR)
    .filter((f) => f.toLowerCase().endsWith('.csv'))
    .map((name) => {
      const path = join(GA4_CSV_DIR, name);
      return { name, path, mtime: statSync(path).mtimeMs };
    });

  const byCategory = { file1: [], file2: [], file3: [], file4: [], file5: [] };

  for (const f of allCsvs) {
    let category = null;
    let how = '';

    // Try filename patterns first (cheap, predictable).
    for (const [cat, rx] of Object.entries(FILENAME_PATTERNS)) {
      if (rx.test(f.name)) { category = cat; how = 'filename'; break; }
    }

    // Fall back to content sniff for ambiguous / generic-named files.
    if (!category) {
      try {
        category = sniffGA4Report(f.path);
        if (category) how = 'sniffed';
      } catch { category = null; }
    }

    if (category) {
      byCategory[category].push(f);
      result.log.push(`  ${f.name} → ${category} (${how})`);
    } else if (/ga4/i.test(f.name)) {
      // Only warn about unclassified files that *look* like GA4 exports
      // (name contains "ga4"). Other CSVs in data/ are silently ignored.
      result.unknown.push(f);
    }
  }

  for (const cat of ['file1', 'file2', 'file3', 'file4', 'file5']) {
    if (byCategory[cat].length === 0) continue;
    byCategory[cat].sort((a, b) => b.mtime - a.mtime);
    result[cat] = byCategory[cat][0];
  }
  return result;
}

function parseGA4Csv(filepath, mapRow) {
  const lines = readFileSync(filepath, 'utf8').split('\n');
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const fields = t.split(',');
    if (!DATE_RX.test(fields[0])) continue;  // skips headers + Grand-total rows
    out.push(mapRow(fields));
  }
  return out;
}

// ---------------------------------------------------------------------------
// GA4 master feed (Oct 14 2026) — the Apps Script now writes every GA4 dataset
// into one workbook; download it as data/master-feed.xlsx. It replaces the
// per-tab "GA4 Dashboard Feed - GA4 - File N.csv" exports. Tabs (by name):
//   GA4 - File 1..5        same data as the old CSVs (Files 1–5 below)
//   GA4 - File 6           isoYearIsoWeek, channel group, activeUsers
//   GA4 - File 7           yearMonth, channel group, activeUsers
//   GA4 - File 8           isoYearIsoWeek, activeUsers  (GA4-deduplicated per week)
//   GA4 - File 9           yearMonth, activeUsers       (GA4-deduplicated per month)
//   GA4 - Preset Totals    preset, label, startDate, endDate, activeUsers, fiscalQuarter, refreshedAt
//   GA4 - Preset Channels  preset, label, startDate, endDate, channel, activeUsers
// Columns are looked up by header name, so column order can change safely.
// Active Users are NOT additive across days, weeks, months or channels — the
// dashboard reads headline totals from the presets, never from sums.
// ---------------------------------------------------------------------------
const GA4_XLSX = process.env.GA4_XLSX || join(GA4_CSV_DIR, 'master-feed.xlsx');

function ga4FromXlsx(path) {
  const book = readXlsx(path);
  const tab = (n) => {
    const name = Object.keys(book).find((k) => k.trim().toLowerCase() === n.toLowerCase());
    if (!name) return null;
    const rows = book[name].filter((r) => r && r.some((c) => c != null && c !== ''));
    if (!rows.length) return [];
    const head = rows[0].map((h) => String(h ?? '').trim().toLowerCase());
    return rows.slice(1).map((r) => {
      const o = {};
      head.forEach((h, i) => { if (h) o[h] = r[i] ?? null; });
      return o;
    });
  };
  const need = (n) => {
    const t = tab(n);
    if (!t) throw new Error(`${path} has no "${n}" tab.`);
    return t;
  };
  const num = (v) => Number(v) || 0;
  const ymd = (v) => String(v ?? '').replace(/\.0+$/, '').trim(); // 20260320 / "20260320"
  const chan = (o) => String(o.sessionprimarychannelgroup ?? o.channel ?? o['session mutiny - with ai referrals'] ?? '').trim();
  const isDate = (o) => DATE_RX.test(ymd(o.date));

  const file1 = need('GA4 - File 1').filter(isDate).map((o) => ({
    date: ymd(o.date), totalUsers: num(o.totalusers), engagedSessions: num(o.engagedsessions), sessions: num(o.sessions),
  }));
  const file2 = need('GA4 - File 2').filter(isDate).map((o) => ({
    date: ymd(o.date), channelGroup: chan(o), sourceMedium: String(o.sessionsourcemedium ?? ''), eventCount: num(o.eventcount),
  }));
  const file3 = need('GA4 - File 3').filter(isDate).map((o) => ({
    date: ymd(o.date), channelGroup: chan(o), sourceMedium: String(o.sessionsourcemedium ?? ''),
    eventCount: num(o.eventcount), engagedSessions: num(o.engagedsessions), sessions: num(o.sessions), totalUsers: num(o.totalusers),
  }));
  // Oct 15 2026: the Apps Script switched Files 4–9 + presets from engagedSessions /
  // activeUsers to plain `sessions` (File 4: highIntentSessions). A renamed column
  // used to read as all zeros silently — now it throws, naming the tab + headers.
  const metric = (n, rows, col) => {
    if (rows && rows.length && !(col in rows[0])) {
      throw new Error(`"${n}" tab has no "${col}" column (headers: ${Object.keys(rows[0]).join(', ')}). The Apps Script output changed — update ga4FromXlsx().`);
    }
    return rows || [];
  };
  const file4 = metric('GA4 - File 4', tab('GA4 - File 4'), 'highintentsessions').filter(isDate).map((o) => ({ date: ymd(o.date), highIntentSessions: num(o.highintentsessions) }));
  const file5 = metric('GA4 - File 5', tab('GA4 - File 5'), 'sessions').filter(isDate).map((o) => ({ date: ymd(o.date), pagePath: String(o.pagepath ?? ''), sessions: num(o.sessions) }));

  // Sessions by channel (Files 6–9). Keys stay as GA4 writes them: isoWeek 'YYYYWW', yearMonth 'YYYYMM'.
  const wk = (o) => ymd(o.isoyearisoweek);
  const ym = (o) => ymd(o.yearmonth);
  const file6 = metric('GA4 - File 6', tab('GA4 - File 6'), 'sessions').filter((o) => /^\d{6}$/.test(wk(o))).map((o) => ({ isoWeek: wk(o), channelGroup: chan(o), sessions: num(o.sessions) }));
  const file7 = metric('GA4 - File 7', tab('GA4 - File 7'), 'sessions').filter((o) => /^\d{6}$/.test(ym(o))).map((o) => ({ yearMonth: ym(o), channelGroup: chan(o), sessions: num(o.sessions) }));
  const file8 = metric('GA4 - File 8', tab('GA4 - File 8'), 'sessions').filter((o) => /^\d{6}$/.test(wk(o))).map((o) => ({ isoWeek: wk(o), sessions: num(o.sessions) }));
  const file9 = metric('GA4 - File 9', tab('GA4 - File 9'), 'sessions').filter((o) => /^\d{6}$/.test(ym(o))).map((o) => ({ yearMonth: ym(o), sessions: num(o.sessions) }));

  // Presets: exact date ranges precomputed by the Apps Script.
  const periodTotals = {};
  for (const o of metric('GA4 - Preset Totals', tab('GA4 - Preset Totals'), 'sessions')) {
    if (!o.preset) continue;
    periodTotals[o.preset] = {
      label: o.label, startDate: String(o.startdate), endDate: String(o.enddate),
      sessions: num(o.sessions), fiscalQuarter: o.fiscalquarter ?? null, refreshedAt: o.refreshedat ?? null,
    };
  }
  const periodChannels = {};
  for (const o of metric('GA4 - Preset Channels', tab('GA4 - Preset Channels'), 'sessions')) {
    if (!o.preset) continue;
    const p = (periodChannels[o.preset] ||= { label: o.label, startDate: String(o.startdate), endDate: String(o.enddate), channels: [] });
    p.channels.push({ channel: chan(o), sessions: num(o.sessions) });
  }

  for (const [k, n] of Object.entries({ file6, file7, file8, file9 })) if (!n.length) err(`  WARN: GA4 ${k} (sessions by channel) missing or empty in ${path}.`);
  for (const p of ['thisWeek', 'lastWeek', 'last4Weeks', 'quarterToDate', 'fiscalYTD']) {
    if (!periodTotals[p]) err(`  WARN: preset "${p}" missing from "GA4 - Preset Totals".`);
    if (!periodChannels[p]) err(`  WARN: preset "${p}" missing from "GA4 - Preset Channels".`);
  }
  if (!file4.length) err('  WARN: no GA4 File 4 (high-intent sessions) — high-intent card will be empty.');
  if (file1.length === 0) throw new Error(`GA4 File 1 tab in ${path} had zero data rows.`);
  // File 1's header row carries the Apps Script refresh timestamp in a spare cell.
  const stamp = (book[Object.keys(book).find((k) => /file 1$/i.test(k.trim()))]?.[0] || []).find((c) => typeof c === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(c)) || null;
  log(`  GA4 ok (master-feed.xlsx): file1=${file1.length} file2=${file2.length} file3=${file3.length} file4=${file4.length} file5=${file5.length} · AU file6=${file6.length} file7=${file7.length} file8=${file8.length} file9=${file9.length} · presets=${Object.keys(periodTotals).join(',')}`);
  return {
    pulledAt: new Date().toISOString(), source: 'master-feed.xlsx', feedRefreshedAt: stamp,
    file1, file2, file3, file4, file5, file6, file7, file8, file9, periodTotals, periodChannels,
  };
}

async function fetchGA4() {
  if (existsSync(GA4_XLSX)) {
    log(`Reading GA4 master feed ${GA4_XLSX}...`);
    return ga4FromXlsx(GA4_XLSX);
  }
  // Legacy fallback: individual CSV exports (pre Oct 14 2026).
  err(`  WARN: ${GA4_XLSX} not found — falling back to legacy GA4 CSVs (no Active Users data).`);
  log(`Reading GA4 CSVs from ${GA4_CSV_DIR}/...`);

  const found = findGA4Files();
  for (const line of found.log) log(line);
  for (const u of found.unknown) {
    err(`  WARN: ${u.name} didn't match any GA4 report shape — ignoring.`);
  }

  const missing = [];
  if (!found.file1) missing.push('engaged_sessions_by_date');
  if (!found.file2) missing.push('signup_events_by_channel');
  if (!found.file3) missing.push('all_engaged_sessions_by_channel');
  if (missing.length) {
    throw new Error(`Missing GA4 CSV(s) in ${GA4_CSV_DIR}/: ${missing.join(', ')}. Export the free-form reports from GA4 and drop them in.`);
  }

  const file1Csv = found.file1;
  const file2Csv = found.file2;
  const file3Csv = found.file3;

  // File 1: Date, Total users, Engaged sessions, Sessions (4 cols, stable).
  const file1 = parseGA4Csv(file1Csv.path, (f) => ({
    date:            f[0],
    totalUsers:      Number(f[1]) || 0,
    engagedSessions: Number(f[2]) || 0,
    sessions:        Number(f[3]) || 0,
  }));

  // File 2: Date, Channel, Source/Medium, [N week-bucket counts...], Total.
  // The last numeric column is the Total event count — works whether GA4
  // bucketed the export into 1 week, 2 weeks, or 12 weeks.
  const file2 = parseGA4Csv(file2Csv.path, (f) => ({
    date:         f[0],
    channelGroup: f[1],
    sourceMedium: f[2],
    eventCount:   Number(f[f.length - 1]) || 0,
  }));

  // File 3: Date, Channel, Source/Medium, Event count, Engaged sessions,
  // Sessions, Total users (7 cols, stable).
  const file3 = parseGA4Csv(file3Csv.path, (f) => ({
    date:            f[0],
    channelGroup:    f[1],
    sourceMedium:    f[2],
    eventCount:      Number(f[3]) || 0,
    engagedSessions: Number(f[4]) || 0,
    sessions:        Number(f[5]) || 0,
    totalUsers:      Number(f[6]) || 0,
  }));

  // File 4: Date, High-intent engaged sessions — one aggregated daily number
  // from GA4's high-intent page filter, so a session that hits several
  // high-intent pages counts once. Optional (the ?beta card shows "—" without it).
  const file4 = found.file4 ? parseGA4Csv(found.file4.path, (f) => ({
    date:                      f[0],
    highIntentEngagedSessions: Number(f[1]) || 0,
  })) : [];
  // File 5: Date, Page path, Engaged sessions — per-page breakdown of the same
  // filter. Sessions repeat across pages, so never sum this for reach.
  const file5 = found.file5 ? parseGA4Csv(found.file5.path, (f) => ({
    date:            f[0],
    pagePath:        f[1],
    engagedSessions: Number(f[2]) || 0,
  })) : [];
  if (!found.file4) err('  WARN: no GA4 File 4 (high-intent engaged sessions) — high-intent card will be empty.');

  if (file1.length === 0) throw new Error(`GA4 file1 (${file1Csv.name}) had zero data rows.`);
  log(`  GA4 ok (CSVs): file1=${file1.length} rows (${file1Csv.name}), file2=${file2.length} (${file2Csv.name}), file3=${file3.length} (${file3Csv.name}), file4=${file4.length} (${found.file4?.name || 'missing'}), file5=${file5.length} (${found.file5?.name || 'missing'}).`);
  return { pulledAt: new Date().toISOString(), file1, file2, file3, file4, file5 };
}

// ===========================================================================
// Amplitude — Dashboard REST API event segmentation
// Docs: https://www.docs.developers.amplitude.com/analytics/apis/dashboard-rest-api/
// ===========================================================================
function ampBasicAuth() {
  return 'Basic ' + Buffer.from(`${AMP_KEY}:${AMP_SECRET}`).toString('base64');
}
function ymdCompact(s)  { return s.replaceAll('-', ''); } // 2026-04-27 → 20260427

async function ampSegmentation({ event, start, end, metric = 'uniques', interval = 1, segments = null }) {
  // The Dashboard REST API's top-level `g` param only accepts user properties.
  // For event-property group-by, the group_by descriptor goes INSIDE the
  // event spec's `group_by` array. Pass that via the `event` arg directly.
  const params = new URLSearchParams();
  params.append('e', JSON.stringify(event));
  params.append('start', ymdCompact(start));
  params.append('end', ymdCompact(end));
  params.append('m', metric);
  params.append('i', String(interval));
  // Optional segment filter (`s`). Supports behavioral-cohort filtering via
  // { prop: 'userdata_cohort', op: 'is', values: ['<cohortId>'] } — used to
  // restrict the Team split to org-creators.
  if (segments) params.append('s', JSON.stringify(segments));
  const url = `https://amplitude.com/api/2/events/segmentation?${params.toString()}`;
  const res = await fetch(url, { headers: { Authorization: ampBasicAuth() } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Amplitude HTTP ${res.status}: ${body.slice(0, 400)}`);
  }
  return res.json();
}

async function fetchAmplitude() {
  if (!AMP_KEY || !AMP_SECRET) {
    log('Skipping Amplitude — AMPLITUDE_API_KEY / AMPLITUDE_SECRET not set.');
    return { referralSources: [], pulledAt: null };
  }
  log('Fetching Amplitude (referral_source breakdown + accepted invites)...');

  // Dec 15 2026 (Nick): the old dashboard's Amplitude pulls (daily signups,
  // Signups by Team roles / rolesAll, companySetupDaily, carried-forward dedup)
  // were removed — the current dashboard never read them. Kept: the
  // referral_source breakdown + accepted invites (fallback for the channel table).

  // Per-referral_source breakdown — same window + filter, plus the
  // "referral_source is not (none)" filter, plus an event-level group_by.
  // The group_by descriptor for an event property lives INSIDE the event
  // spec (under `group_by`), not in the top-level `g` query param.
  const eventWithRefFilter = {
    event_type: '[Onboarding] Company Setup Complete',
    filters: [
      { subprop_op: 'does not contain', subprop_key: 'email',           subprop_type: 'event', subprop_value: ['mutinyhq', 'mutiny', 'gomomentic', ...SPAM_DOMAINS] },
      { subprop_op: 'is not',           subprop_key: 'referral_source', subprop_type: 'event', subprop_value: ['(none)'] },
    ],
    group_by: [{ type: 'event', value: 'referral_source' }],
  };
  const ref = await ampSegmentation({
    event: eventWithRefFilter,
    start: WINDOW_START,
    end:   WINDOW_END,
  });

  // Per-group totals live in data.seriesLabels (the referral_source values)
  // and data.series (parallel arrays of per-interval counts). data.xValues
  // is the date axis. We now keep the per-day breakdown so the JSX can slice
  // the pie by an arbitrary window (Last 30 days vs Last 4 complete weeks).
  //
  // Label shape from Amplitude's REST API: `[event_index, group_value]` —
  // e.g. [0, "google"]. The `event_index` is 0 for our single-event query.
  // We want the last STRING element of the label array; using the first
  // non-"referral_source" element wrongly catches the numeric 0.
  const refLabels = ref?.data?.seriesLabels ?? [];
  const refSeries = ref?.data?.series ?? [];
  const refXValues = ref?.data?.xValues ?? [];
  const extractLabel = (label) => {
    if (typeof label === 'string') return label;
    if (Array.isArray(label)) {
      const stringParts = label.flat().filter((x) => typeof x === 'string' && x !== 'referral_source');
      return stringParts[stringParts.length - 1] ?? String(label);
    }
    return String(label);
  };
  // Output shape: [{ source, count (total over window), daily: { 'YYYYMMDD': n } }]
  // The total `count` is kept for backward compatibility and convenience;
  // the JSX can use `daily` to recompute totals over any sub-window.
  const referralSources = refLabels.map((label, i) => {
    const src = extractLabel(label);
    const series = refSeries[i] || [];
    const daily = {};
    let count = 0;
    for (let j = 0; j < refXValues.length; j++) {
      const n = Number(series[j]) || 0;
      const dateKey = ymdCompact(refXValues[j]);
      daily[dateKey] = n;
      count += n;
    }
    return { source: src, count, daily };
  }).filter((r) => r.count > 0);

  // ---- Accepted invites (amplitude.inviteAcceptedDaily) ------------------
  // Daily unique "User Invitation Completed" — people who joined by accepting
  // an invite. Used by the ?beta "Sign ups and conversion by channel" table to
  // show "Accepted an invite" as its own row (Nick, Oct 7: accepted an invite =
  // this event fired; joining a teammate's company without it is separate).
  // NO internal-email filter, to match the Metabase signups the table is
  // computed from (which include staff). Fresh window is
  // merged over the prior series so older history survives; carried forward if
  // the pull fails.
  let inviteAcceptedDaily = null;
  {
    let fresh = null;
    try {
      const inv = await ampSegmentation({ event: { event_type: 'User Invitation Completed' }, start: WINDOW_START, end: WINDOW_END, interval: 1, metric: 'uniques' });
      const s = inv?.data?.series?.[0] ?? [];
      const x = inv?.data?.xValues ?? [];
      if (x.length) {
        fresh = {};
        for (let i = 0; i < x.length; i++) fresh[ymdCompact(x[i])] = Number(s[i]) || 0;
        log(`  Amplitude: pulled inviteAcceptedDaily (${x.length} days, ${Object.values(fresh).reduce((a, b) => a + b, 0)} accepted invites).`);
      }
    } catch (err) {
      log(`  Amplitude: inviteAcceptedDaily pull failed (${err.message}) — will carry forward the previous series.`);
    }
    let prev = null;
    try { prev = existsSync(OUT_PATH) ? JSON.parse(readFileSync(OUT_PATH, 'utf8')).amplitude?.inviteAcceptedDaily : null; } catch { /* none */ }
    if (prev || fresh) inviteAcceptedDaily = { ...(prev || {}), ...(fresh || {}) };
  }

  log(`  Amplitude ok: ${referralSources.length} unique referral_source values.`);
  return { referralSources, ...(inviteAcceptedDaily ? { inviteAcceptedDaily } : {}), pulledAt: new Date().toISOString() };
}

// ===========================================================================
// HubSpot — Stage 0/1 enterprise deals (the Enterprise meetings card).
// Dec 15 2026 (Nick): the old dashboard's HubSpot pulls — Talk to Sales contacts
// (hubspot.meetings) and the active-logos series (hubspot.logos: revenue repo /
// HubSpot proxy, .github/workflows/refresh-logos.yml) — were removed; nothing read them.
// ===========================================================================
async function fetchHubspot() {
  if (!HUBSPOT_TOKEN) {
    log('Skipping HubSpot — HUBSPOT_PRIVATE_APP_TOKEN not set.');
    return { enterpriseDeals: null, pulledAt: null };
  }
  log('Fetching HubSpot (Stage 0/1 enterprise deals)...');
  const enterpriseDeals = await fetchEnterpriseDeals();
  return { enterpriseDeals, pulledAt: new Date().toISOString() };
}

// New Business pipeline (b51ce325…) deals that entered Stage 0 "0 - Interest"
// or Stage 1 "1 - Discovery", dated by whichever came first. One row per deal.
// Test / internal deals (name contains "test" or "mutiny") and the known
// excluded deal ids (hubspot-crm skill) are dropped.
const NB_PIPELINE = 'b51ce325-f596-4cfe-ac1a-905471fc66a9';
const STAGE0_ENTERED = 'hs_v2_date_entered_8c55c259_5132_4198_a4b9_36b19723b348_349393935'; // 0 - Interest
const STAGE1_ENTERED = 'hs_v2_date_entered_4ff97a89_00bc_47ac_9033_876618cff081_696370426'; // 1 - Discovery
const EXCLUDED_DEAL_IDS = new Set(['58268249692', '58363143555', '58562087729', '58630518806']);
const TEST_DEAL_RX = /\btest\b|mutiny/i;
async function fetchEnterpriseDeals() {
  const sinceMs = String(Date.parse(`${WINDOW_START}T00:00:00Z`));
  const body = (enteredProp, after) => ({
    filterGroups: [{ filters: [
      { propertyName: 'pipeline', operator: 'EQ', value: NB_PIPELINE },
      { propertyName: enteredProp, operator: 'GTE', value: sinceMs },
    ] }],
    properties: ['dealname', 'dealstage', 'createdate', 'hs_analytics_source', STAGE0_ENTERED, STAGE1_ENTERED],
    limit: 100,
    ...(after ? { after } : {}),
  });
  const byId = new Map();
  for (const prop of [STAGE0_ENTERED, STAGE1_ENTERED]) {
    let after;
    do {
      const res = await fetch('https://api.hubapi.com/crm/v3/objects/deals/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${HUBSPOT_TOKEN}` },
        body: JSON.stringify(body(prop, after)),
      });
      if (!res.ok) throw new Error(`HubSpot deals HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const j = await res.json();
      for (const d of j.results || []) byId.set(d.id, d);
      after = j.paging?.next?.after;
    } while (after);
  }
  const toDay = (v) => {
    if (!v) return null;
    const t = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
  };
  const endDay = WINDOW_END;
  const out = [];
  for (const [id, d] of byId) {
    const p = d.properties || {};
    if (EXCLUDED_DEAL_IDS.has(String(id)) || TEST_DEAL_RX.test(p.dealname || '')) continue;
    const s0 = toDay(p[STAGE0_ENTERED]);
    const s1 = toDay(p[STAGE1_ENTERED]);
    const first = [s0, s1].filter(Boolean).sort()[0];
    if (!first || first < WINDOW_START || first > endDay) continue;
    out.push({
      date: first.replaceAll('-', ''),
      dealId: String(id),
      name: (p.dealname || '').replace(/&amp;/g, '&'),
      company: (p.dealname || '').replace(/&amp;/g, '&').replace(/\s*-?\s*\d{1,2}\/\d{1,2}\/\d{2,4}\s*$/, '').trim(),
      enteredVia: s0 && (!s1 || s0 <= s1) ? 'Stage 0 (Interest)' : 'Stage 1 (Discovery)',
      stage: p.dealstage || '',
      source: p.hs_analytics_source || '',
    });
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  log(`  HubSpot ok: ${byId.size} New Business deals entered Stage 0/1 since ${WINDOW_START} → ${out.length} enterprise meetings (test deals excluded).`);
  return out;
}

// ===========================================================================
// Orchestrate
// ===========================================================================
let payload;
const betaFailures = [];
if (ga4Only) {
  // GA4-only refresh: re-read data/master-feed.xlsx and patch src/data.json's
  // ga4 block in place (no Amplitude / HubSpot calls, window not rolled).
  if (!existsSync(OUT_PATH)) {
    err(`--ga4-only needs an existing ${OUT_PATH} to patch. Run a full pull-data first.`);
    process.exit(1);
  }
  const data = JSON.parse(readFileSync(OUT_PATH, 'utf8'));
  data.ga4 = await fetchGA4();
  writeFileSync(OUT_PATH, JSON.stringify(data, null, 2));
  log(`Patched ${OUT_PATH} ga4 from ${data.ga4.source || 'CSVs'}.`);
  process.exit(0);
} else if (inputPath) {
  log(`Reading from local file: ${inputPath}`);
  payload = JSON.parse(readFileSync(inputPath, 'utf8'));
} else {
  // ?beta sources (Oct 15 2026, Nick): part of the daily pull so nothing is
  // skipped. Order matters — ingest-signups reads pull-posthog's output.
  // Each runs as its own script; a failure warns and the refresh carries on
  // (that source just keeps its previous data). --skip-beta turns this off.
  if (!process.argv.includes('--skip-beta')) {
    const { spawnSync } = await import('node:child_process');
    const steps = [
      ['Stripe paying companies', 'scripts/pull-stripe.mjs'],
      // Dec 15 2026 (Nick): Amplitude answers/invites (pull-amp-events.mjs) dropped —
      // its Export API kept failing. ingest-signups now takes them from PostHog
      // from Oct 21 (pull-posthog below) + the frozen Amplitude cache before that.
      // Oct 21 2026: PostHog new-onboarding outcomes (src/beta-posthog.json) + org joins
      // by join type (data/posthog/org_joins.json). Before ingest-signups, which reads the joins.
      ['PostHog new onboarding + org joins', 'scripts/pull-posthog.mjs'],
      // Dec 1 2026 (Nick): HubSpot original source per sign up since the Nov 17
      // tracking fix → src/beta-hs-sources.json. Needs pull-posthog's creators.
      ['HubSpot original source per sign up', 'scripts/pull-hubspot-sources.mjs'],
      ['Signups + credits (Metabase CSVs in data/data-queries/)', 'scripts/ingest-signups.mjs'],
      // Oct 23 2026: daily PostHog-vs-signups org creator check → reports/org-creators-compare.html.
      ['Org creators check: PostHog vs signups', 'scripts/compare-org-creators.mjs'],
      // Nov 22 2026 (Nick): flag unusual activity (multi-org, domain bursts, disposable
      // emails, spikes) → reports/unusual-activity.md. Read-only; Claude summarizes it at each refresh.
      ['Unusual activity check', 'scripts/flag-unusual-activity.mjs'],
      // Oct 16 2026: Framer website visitors (every CSV in data/framer/ → src/framer.json).
      ['Framer website visitors (CSVs in data/framer/)', 'scripts/ingest-framer.mjs'],
    ];
    for (const [name, script] of steps) {
      log(`?beta: ${name} (${script})...`);
      const r = spawnSync(process.execPath, [script], { stdio: 'inherit', env: process.env });
      if (r.status !== 0) {
        err(`  WARN: ?beta step "${name}" failed (exit ${r.status ?? r.signal}) — it keeps its previous data. Re-run: node ${script}`);
        betaFailures.push(name);
      }
    }
  }

  // Run all three in parallel (Peec copy dropped Dec 15 2026 — AEO reads data/peec*.json itself). If any single source fails, surface the error
  // but write what we got — partial data is better than a stale build that
  // silently masks a broken pipeline. The dashboard's "Last updated" line
  // will reflect the most recent successful pulledAt.
  const [ga4Result, amplitudeResult, hubspotResult] = await Promise.allSettled([
    fetchGA4(),
    fetchAmplitude(),
    fetchHubspot(),
  ]);

  const fail = [];
  if (ga4Result.status       === 'rejected') fail.push(`GA4: ${ga4Result.reason.message}`);
  if (amplitudeResult.status === 'rejected') fail.push(`Amplitude: ${amplitudeResult.reason.message}`);
  if (hubspotResult.status   === 'rejected') fail.push(`HubSpot: ${hubspotResult.reason.message}`);

  // Preserve previous data on fetch failure (don't clobber good data with
  // empty fallbacks just because a single source had a transient error).
  // Read the existing src/data.json if it exists.
  let prev = {};
  if (existsSync(OUT_PATH)) {
    try { prev = JSON.parse(readFileSync(OUT_PATH, 'utf8')); }
    catch { prev = {}; }
  }
  const preserve = (name, fallbackEmpty) => {
    const prior = prev[name];
    if (prior && !prior.error) return { ...prior, _staleFromPrevRun: true };
    return fallbackEmpty;
  };

  payload = {
    pulledAt: new Date().toISOString(),
    window:   { start: WINDOW_START, end: WINDOW_END },
    ga4:       ga4Result.status       === 'fulfilled' ? ga4Result.value       : preserve('ga4',       { file1: [], file2: [], file3: [], error: ga4Result.reason?.message }),
    amplitude: amplitudeResult.status === 'fulfilled' ? amplitudeResult.value : preserve('amplitude', { referralSources: [], error: amplitudeResult.reason?.message }),
    hubspot:   hubspotResult.status   === 'fulfilled' ? hubspotResult.value   : preserve('hubspot',   { enterpriseDeals: null, error: hubspotResult.reason?.message }),
  };

  // Keep the prior Stage 0/1 enterprise deals if this run's deals pull failed.
  if (payload.hubspot && !payload.hubspot.enterpriseDeals && prev.hubspot?.enterpriseDeals) {
    payload.hubspot.enterpriseDeals = prev.hubspot.enterpriseDeals;
  }

  if (fail.length) {
    err('Some sources failed:');
    for (const f of fail) err(`  - ${f}`);
    // Hard fail only if GA4 dies — that's the only one the dashboard fully
    // depends on right now. Amplitude/HubSpot have manual-snapshot fallbacks
    // baked into the JSX during the transition.
    if (ga4Result.status === 'rejected') {
      err('Aborting — GA4 is the only required source.');
      process.exit(1);
    }
  }
}

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2));
log(`Wrote ${OUT_PATH} — window=${payload.window?.start}..${payload.window?.end}, pulledAt=${payload.pulledAt}`);
if (betaFailures.length) err(`WARN: ?beta steps that failed (still on old data): ${betaFailures.join(', ')}`);
