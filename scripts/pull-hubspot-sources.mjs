#!/usr/bin/env node
// HubSpot original source for every sign up (Nick, Dec 1 2026).
//
// Since Nov 17 2026 the app's /register page loads the HubSpot tracking code and
// identifies the visitor before the sign up request, so the HubSpot contact gets
// a real Original Source (Organic Search → Google, Direct → first page, …)
// instead of Offline sources → Twilio Segment. See TRACKING_GAPS.md /
// the Oct 13 attribution investigation.
//
// For each sign up (PostHog Organization Created creator, same people as the
// dashboard's Sign ups) whose company was created after TRACKING_FROM_UTC, this
// looks up the HubSpot contact by email and keeps its original source properties:
//   hs_analytics_source           → src  (ORGANIC_SEARCH, DIRECT_TRAFFIC, …)
//   hs_analytics_source_data_1    → d1   (drill-down 1: keywords / first page / campaign)
//   hs_analytics_source_data_2    → d2   (drill-down 2: GOOGLE / BING / utm source…)
//   hs_object_source_detail_1     → rec  (record source: Tracking code interaction, Twilio Segment, …)
//   createdate                    → cr   (pre = contact existed > 1 day before the sign up,
//                                        so its original source is from an older visit)
// Writes src/beta-hs-sources.json keyed by user id — no emails, so nothing to mask.
//
// Env (.env.local): HUBSPOT_PRIVATE_APP_TOKEN (contacts read). HubSpot is blocked
// from the Cowork sandbox — this runs on Nick's Mac (part of npm run pull-data,
// after pull-posthog).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { readSrcJson } from './lib/read-src.mjs';
import { isExcludedEmail } from './excluded-emails.mjs';

if (existsSync('.env.local')) {
  for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const val = m[2].replace(/^['"]|['"]$/g, '');
    if (!process.env[m[1]]) process.env[m[1]] = val;
  }
}
const TOKEN = process.env.HUBSPOT_PRIVATE_APP_TOKEN;
const OUT = 'src/beta-hs-sources.json';

// First sign up with a tracked source: Nov 17 2026 19:05 UTC (2:05 PM ET); the
// last Segment-only one was 17:15 UTC. Sign ups before this keep Offline sources
// and are left out of the card.
const TRACKING_FROM_UTC = '2026-11-17T19:00:00Z';
const PROPS = ['email', 'createdate', 'hs_analytics_source', 'hs_analytics_source_data_1', 'hs_analytics_source_data_2', 'hs_object_source_detail_1'];

const ph = readSrcJson('src/beta-posthog.json');
const creators = (ph?.creators || []).filter((c) => !c.viaExport && c.orgUtc && c.orgUtc >= TRACKING_FROM_UTC && c.email && !isExcludedEmail(c.email));

async function batchRead(emails) {
  const res = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/batch/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ idProperty: 'email', properties: PROPS, inputs: emails.map((id) => ({ id })) }),
  });
  // 207 = some inputs not found (fine — those sign ups have no HubSpot contact yet).
  if (!res.ok && res.status !== 207) throw new Error(`HubSpot batch read ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()).results || [];
}

async function main() {
  if (!TOKEN) throw new Error('HUBSPOT_PRIVATE_APP_TOKEN missing (.env.local)');
  const emails = [...new Set(creators.map((c) => c.email.toLowerCase()))];
  const byEmail = new Map();
  for (let i = 0; i < emails.length; i += 100) {
    for (const r of await batchRead(emails.slice(i, i + 100))) {
      const p = r.properties || {};
      if (p.email) byEmail.set(p.email.toLowerCase(), { id: r.id, ...p });
    }
  }
  const day = (utc) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(utc));
  const signups = creators.map((c) => {
    const h = byEmail.get(c.email.toLowerCase());
    const base = { uid: c.uid, d: c.org ? c.org.slice(0, 10) : day(c.orgUtc), orgUtc: c.orgUtc };
    if (!h) return { ...base, src: null };
    const pre = h.createdate && (new Date(c.orgUtc) - new Date(h.createdate)) > 86400000 ? 1 : 0;
    return { ...base, hs: String(h.id), src: h.hs_analytics_source || null, d1: h.hs_analytics_source_data_1 || '', d2: h.hs_analytics_source_data_2 || '', rec: h.hs_object_source_detail_1 || '', cr: h.createdate || null, ...(pre ? { pre } : {}) };
  }).sort((a, b) => (a.orgUtc < b.orgUtc ? -1 : 1));
  const out = {
    source: 'HubSpot contacts (Original Traffic Source), looked up by sign up email',
    pulledAt: new Date().toISOString(),
    trackingFromUtc: TRACKING_FROM_UTC,
    firstDay: day(TRACKING_FROM_UTC),
    lastOrgUtc: signups.length ? signups[signups.length - 1].orgUtc : null,
    signups,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  const missing = signups.filter((s) => !s.src).length;
  const counts = signups.reduce((m, s) => ((m[s.src || 'no contact'] = (m[s.src || 'no contact'] || 0) + 1), m), {});
  console.log(`pull-hubspot-sources: ${signups.length} sign ups since ${TRACKING_FROM_UTC} → ${OUT}${missing ? ` (${missing} with no HubSpot contact)` : ''}`);
  console.log('  ' + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · '));
}

main().catch((e) => { console.error(`pull-hubspot-sources: ${e.message}`); process.exit(1); });
