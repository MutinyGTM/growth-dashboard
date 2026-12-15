# Mutiny Growth Dashboard — Guide

A plain-English guide to what this dashboard shows, how to refresh it, and the quirks worth knowing before you trust a number. Paste this straight into Notion (it imports Markdown natively). Rewritten Dec 15 2026.

---

## What it is

One page tracking Mutiny's self-serve (PLG) funnel, plus AI-engine visibility.

- **Lives at:** `github.com/MutinyGTM/growth-dashboard`, deployed to GitHub Pages.
- **Tabs** (along the funnel bar at the top):
  1. **Website visitors** — people who reach mutinyhq.com, by channel and high-intent pages
  2. **Visitor → sign up** — sign ups, the channel table, enterprise meetings
  3. **Sign up → activated** — onboarding, A1 and A2 activation, returning users
  4. **Paid** — self-serve companies paying in Stripe, and the users in them
  5. **Retained** — do paying companies keep paying (monthly cohorts), credits used
  6. **Expanding** — not built yet
- **AEO tab:** add `?aeo` to the URL. Shows Mutiny's visibility in AI answers (Peec), what AI reads, a backlog and outreach list.
- **Filter by** (top of page): **Granularity** (Daily / Weekly / Monthly) and **Date range** (presets like last 30 days, this quarter, or a custom range). Default: Daily, from Oct 21 2026 to the latest data. Quarters and years are **fiscal** (the year starts Feb 1).

### Where the numbers come from

| Source | Feeds |
|---|---|
| **Framer Analytics** (CSV export) | Website visitors |
| **Metabase** (CSV exports) | Sign up rows, onboarding steps, credits |
| **PostHog** | Sign ups from Oct 21 2026, org joins, activation (A1/A2), onboarding, each sign up's "How did you hear about us?" answer |
| **Stripe** | Paid and retained companies |
| **HubSpot** | Enterprise meetings (deals entering Stage 0/1), original source per sign up |
| **Amplitude** | Channel answer totals and accepted invites, as a backup only |
| **GA4** (workbook download) | Still pulled; its cards are hidden |
| **Peec AI** | AEO tab |

---

## How to refresh the data (daily)

Do these in order. Steps marked **Cowork** are things you ask Claude to do; the rest are terminal or downloads.

1. **Sync first, while your tree is clean:**
   ```sh
   git pull --rebase
   ```
2. **Download the inputs:**
   - **GA4:** GA4 Dashboard Feed → Extensions → Apps Script → run `refreshGA4()` → download the whole workbook as `data/master-feed.xlsx`.
   - **Metabase:** put the latest CSVs (including `all_users.csv`) in `data/data-queries/`. A scheduled job downloads them each morning to `~/Metabase Exports/growth-dashboard`.
   - **Framer:** export a small Framer Analytics CSV (yesterday → today) into `data/framer/`. Keep the older files there.
3. **Refresh Peec** — tell Cowork: *"refresh data/peec.json"* **(Cowork)**. This appends the last **full** day to `data/peec-v2.json` (today's partial day is skipped because it would misstate visibility).
4. **Pull the data:**
   ```sh
   npm run pull-data
   ```
   This pulls Stripe, PostHog and HubSpot, ingests the Metabase / Framer / GA4 files, and writes the reports. **If it prints a Stripe STOP** (a self-serve customer on an annual plan), decide how to handle that customer, then run `node scripts/pull-stripe.mjs` on its own.
5. **Review the reports** — Cowork summarizes `reports/unusual-activity.md` (multi-company sign ups, domain bursts, spikes) and `reports/org-creators-compare.html` (PostHog vs dashboard org creators). Nothing is excluded without your OK.
6. **Refresh AEO** — tell Cowork: *"refresh AEO"* **(Cowork)**. Follows `data/aeo/REFRESH.md`. Must run after `pull-data` and before the build.
7. **Build WITHOUT re-pulling:**
   ```sh
   npm run build:nodata
   ```
   This first masks every email in the dashboard's data files (`j•••••@acme.com`) because the repo and site are public. Real emails stay in `data/unmasked/` on your Mac only.
8. **Commit & push** (GitHub Pages rebuilds in ~60–90s):
   ```sh
   git add . && git commit -m "data refresh" && git push
   ```

---

## What the main numbers mean

- **Sign up** = a person who **created a company** (an org creator).
  - From **Oct 21 2026**: PostHog `[Activation] Organization Created`, counted once per person, on the Eastern day it happened. This matches PostHog.
  - Before that: the first sign up on each company in the Metabase export.
  - Counting starts **Feb 16 2026**.
- **Total users** = everyone who signed up, including people who joined a teammate's company.
- **Left out of every metric:** internal accounts (`@mutinyhq.com`, the `@gomomentic.com` test account), blocked spam domains, and **never-completed** sign ups (no named company — viewable via the button under the channel card).
- **Activated** = **A2: recorded 3 meetings** (PostHog `[Activation] A2 Reached`), tracked from Oct 29 2026. **A1** = created 3 threads.
- **Completed onboarding** = connected Gmail + connected Calendar + signed in to the Recorder.
- **Channel** (Sign ups by channel table): each sign up's own "How did you hear about us?" answer; otherwise *Joined via invite*, *Joined via domain match*, *Joined (method unknown)*, or *Other (no answer)*. Rows add up to the total.
- **Website visitor** = one Framer visitor id. Framer resets ids daily, so a visitor ≈ one person on one day; a weekly number adds up the days.
- **Paying company** = a self-serve company with Stripe recurring revenue above $0 (enterprise customers excluded).

---

## Gotchas — read before trusting a number

- **Don't run `pull-data` twice.** It re-rolls the reporting window. After the one pull, only `build:nodata`.
- **Every date is Eastern time.** Metabase stores Pacific time; the ingest converts it.
- **Data sources start on different days**, so each card prints its own date range under the title ("earliest available data" when it's clipped). Framer from Feb 4, sign ups Feb 16, Stripe Mar 26, enterprise meetings Apr 3, activation (A2) Oct 29.
- **Activation data is new.** Sign ups since Oct 21 often haven't had time to reach A2 yet.
- **The PostHog vs dashboard org-creator check** may show a few dashboard-only people (in the Metabase export but no PostHog event). They count as Total users, not sign ups.
- **Repeat sign ups are real.** The same email creating several companies counts each time, except for domains flagged as one company (`src/multi-org-consolidate.json`).
- **GA4 is still required** by `pull-data` even though its cards are hidden. Keep downloading the workbook.

---

## Quick reference

| Item | Value |
|---|---|
| Repo | `github.com/MutinyGTM/growth-dashboard` |
| Sign up | Org creator; PostHog Organization Created from Oct 21 2026 |
| Activated | A2 = recorded 3 meetings (from Oct 29 2026) |
| Fiscal year | Starts Feb 1 |
| Refresh | inputs → `npm run pull-data` → refresh AEO → `npm run build:nodata` → push |
| AEO tab | add `?aeo` to the URL |
| Deploy | `git push` to `main` (Pages rebuilds ~60–90s) |
