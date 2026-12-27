# Cowork thread handoff — Mutiny Growth Dashboard

Read this first when starting a fresh thread on this project. It describes the dashboard **as it is now** (rewritten Dec 15 2026). `CONTEXT.md` is historical — it describes the pre-Oct 2026 dashboard, which has been deleted.

For the plain-English refresh steps and metric definitions, see `DASHBOARD_GUIDE.md`.

---

## What this is

One React/Recharts dashboard tracking Mutiny's PLG funnel: website visitors → sign ups → activated → paid → retained → expanding. Repo: `github.com/MutinyGTM/growth-dashboard`. Built with Vite + vite-plugin-singlefile into one self-contained `dist/index.html` (~9 MB, mostly `src/data.json`); deploys to GitHub Pages on every push to `main` via `.github/workflows/deploy.yml`.

### Routes

There is **one page and no query-param routes**:

| URL | Shows |
|---|---|
| *(none)* | The dashboard. Tabs are hash links: `#visitors`, `#signup` (default), `#activation`, `#paid`, `#retained`, `#expanding` |

Removed Dec 27 2026: `?aeo` (the AEO tab; old links land on the default page). Its components (`aeo_*.jsx`), `src/aeo.json` and `data/aeo/` are still in the repo but nothing on the page loads them.

Removed Dec 15 2026: `?original` (the old dashboard, `mutiny_growth_dashboard.jsx`, deleted), `?posthog` (PostHog-built signup rows for comparison, deleted), `?beta` (old links still land on the default page).

---

## File layout

| Path | Role |
|---|---|
| `beta_dashboard.jsx` | The dashboard (~7,200 lines). Name kept from when it lived behind `?beta`. |
| `aeo_section.jsx`, `aeo_tour.jsx`, `aeo_peec_charts.jsx`, `aeo_action_board.jsx`, `aeo_ask.jsx` | AEO tab |
| `channel-categorization.js` | Buckets "How did you hear about us?" answers into channels |
| `src/main.jsx` | React root, mounts `beta_dashboard.jsx` |
| `src/data.json` | GA4 + Amplitude referral/invite totals + HubSpot Stage 0/1 deals. Written by `pull-data`. |
| `src/beta-signups.json` | One row per user + company sign up, with milestones. Written by `ingest-signups`. |
| `src/beta-posthog.json`, `src/beta-org-creators.json` | PostHog org creators + new-onboarding outcomes. Written by `pull-posthog`. |
| `src/beta-paying.json`, `src/beta-credits.json` | Stripe paying PLG companies; credit allowance/usage. `pull-stripe` / `ingest-signups`. |
| `src/beta-hs-sources.json` | HubSpot original source per sign up (since Nov 17 2026). `pull-hubspot-sources`. |
| `src/framer.json` | Framer website visitors. `ingest-framer`. |
| `src/aeo.json` | AEO tab data. `build-aeo`. |
| `src/multi-org-consolidate.json` | Domains whose multi-company creators count once |
| `data/` | Inputs (mostly gitignored, PII): `master-feed.xlsx` (GA4), `data-queries/` (Metabase CSVs), `framer/` (Framer CSVs), `posthog/`, `stripe/`, `amplitude/` (frozen cache), `peec.json` (frozen), `peec-v2.json`, `aeo/` |
| `config/enterprise_customers.json` | Stripe enterprise corrections + ignored customers |
| `scripts/` | All pull / ingest / check scripts (below) |
| `reports/` | `org-creators-compare.html`, `unusual-activity.md` (written every refresh) |
| `TRACKING_GAPS.md` | Known tracking gaps between sources |
| `.env.local` | API keys (Amplitude, HubSpot, PostHog, Stripe, Metabase). Gitignored. |

---

## Build & deploy

```sh
npm run pull-data     # the full daily data refresh (see pipeline below)
npm run build:nodata  # mask emails, then vite build — use this, always
npm run dev           # vite dev server, localhost:5173
npm run preview       # serves built dist/, localhost:4173
```

- **Never `npm run build`** for code changes: it runs `pull-data` first. In the sandbox that re-pulls with no API access and marks sources `_staleFromPrevRun`.
- **Deploy:** `git push` to `main`. CI runs `npm ci` → `npm run build:nodata` → Pages. ~60–90s. CI has no API keys; it builds from the committed `src/*.json`.
- `build:nodata` runs `scripts/mask-emails.mjs` first: emails in committed `src/*.json` become `j•••••@domain` (the repo and site are public). Real ones live in gitignored `data/unmasked/`; scripts read them via `scripts/lib/read-src.mjs`.

---

## Data pipeline — `npm run pull-data`

Runs these steps in order (each is its own script; a failure warns and that source keeps its previous data; `--skip-beta` skips them):

1. `pull-stripe.mjs` — Stripe paying PLG companies → `src/beta-paying.json`. **Stops (exit 1) if a non-enterprise customer has an annual subscription** — resolve in `config/enterprise_customers.json` (`stripe_customer_ids` = enterprise, `ignore_stripe_customer_ids` = leave out), then `node scripts/pull-stripe.mjs`.
2. `pull-posthog.mjs` — org creators, org joins (invite / domain match), signup + onboarding events, A1/A2. Incremental, weekly full rebuild (`-- --full` to force).
3. `pull-hubspot-sources.mjs` — HubSpot original source per sign up.
4. `ingest-signups.mjs` — Metabase CSVs in `data/data-queries/` + PostHog + per-person answers/invites → `src/beta-signups.json`, `src/beta-credits.json`.
5. `compare-org-creators.mjs` — PostHog vs dashboard org creators → `reports/org-creators-compare.html`.
6. `flag-unusual-activity.mjs` — multi-org, domain bursts, spikes → `reports/unusual-activity.md`.
7. `ingest-framer.mjs` — every CSV in `data/framer/` → `src/framer.json`.

Then it writes `src/data.json` from three sources in parallel:

- **GA4** — `data/master-feed.xlsx` (the GA4 Dashboard Feed workbook). **Required**: if GA4 fails, pull-data aborts. GA4 cards are hidden (Framer is the visible visitor source) but GA4 still decides where weekly charts end (`CURRENT_DAY`) and appears in the footer — don't remove it without a refactor.
- **Amplitude** — `referral_source` breakdown + daily accepted invites only. Backup for the channel table when per-person data is missing.
- **HubSpot** — New Business deals entering Stage 0/1 (Enterprise meetings card).

**Per-person channel answers (Dec 15 2026):** each sign up's own "How did you hear about us?" answer + accepted invite come from PostHog (`data/posthog/signup_events.json`, events `[Onboarding] Company Setup Complete` with `referral_source`, `User Invitation Completed`) from Oct 21 2026, and from the frozen Amplitude Export cache (`data/amplitude/signup_events.json`) before that. `pull-amp-events.mjs` is no longer run (Amplitude's Export API kept failing with `fetch failed`).

**Removed Dec 15 2026** (only the deleted old dashboard read them): HubSpot Talk to Sales contacts, the active-logos series (revenue repo + `refresh-logos.yml` workflow), Amplitude daily signups / roles / Company Setup / dedup, the Peec copy in `data.json`. The GitHub repo variable `LOGOS_SOURCE` and secret `REVENUE_REPO_TOKEN` are no longer used.

Metabase CSVs: a launchd job (`npm run install-metabase-schedule`, `scripts/pull-metabase.mjs`) downloads them daily to `~/Metabase Exports/growth-dashboard`; ingest reads `data/data-queries/`.

---

## The Peec refresh (AEO tab)

**Not part of the daily refresh since Dec 27 2026:** the AEO tab was removed from the dashboard. Kept for reference.

- `data/peec.json` is **frozen** at Oct 27 2026 (old prompt set). Never append to it.
- `data/peec-v2.json` is the live series since the Oct 28 2026 Peec reset (145 prompts, 6 topics). "Refresh Peec" = append the last **full** day here. `aeo_peec_charts.jsx` imports both files directly; `pull-data` doesn't touch them.
- Peec project `or_0887d1ed-129a-4dcd-a14c-d5fd9905d06c`, Mutiny brand `kw_7af93fc0-d981-4f63-86d5-0fc3348809b3`. Filter every brand + domain query to the 6 topic ids (`meta.topicFilter` in peec-v2.json). AI Sales Assistants is `to_dd7866a1-5c51-4ac0-8df6-e1d3e9c53f7d` (`-4ac0-`, not `-4dcb-`).
- Re-pull the last 3 days of the domain report (date × topic) each time and check every topic is present. Never append today's partial day.
- The rest of the AEO tab: "refresh AEO" → follow `data/aeo/REFRESH.md` (Peec MCP → `data/aeo/raw/` → `npm run build-aeo` → `data/aeo/narrative.json` → `build-aeo` again). Runs after `pull-data`, before `build:nodata`.

---

## Sharp edges

1. **Don't run `pull-data` twice** in one refresh. After it, only `build:nodata`.
2. **Days are Eastern** everywhere (since Nov 7 2026). Metabase timestamps are **Pacific wall-clock**; ingest converts.
3. **Sign ups = org creators** (`signupsIn`); everyone = **Total users** (`allUsersIn`). From Oct 21 2026 sign ups are PostHog `[Activation] Organization Created`, once per person. Use these helpers for any new metric; never dedupe by email (except `multi-org-consolidate.json` domains).
4. **Excluded everywhere:** `@mutinyhq.com`, `@gomomentic.com`, and blocked spam domains — one list in `scripts/excluded-emails.mjs`.
5. **Never-completed sign ups** (no named company) are left out of every sign-up metric; listed via the button under the channel card.
6. **Activated = A2** = `[Activation] A2 Reached` (recorded 3 meetings), tracked from Oct 29 2026. A1 = created 3 threads.
7. **Fiscal year starts Feb 1** (Q1 Feb–Apr … Q4 Nov–Jan). Quarter/year presets are fiscal.
8. **Sandbox:** Stripe, Amplitude, HubSpot and PostHog APIs are blocked from the sandbox; those pulls only run on Nick's Mac. Deleting files in the repo needs Nick's permission (`device_request_delete_permission`). Interrupted git commands can leave `.git/index.lock` — Nick removes it on his Mac.
9. **Every headline number** gets a plain-English hover explainer (`Stat explain=…`). Per-card date ranges print under titles (`from` prop).

---

## Working preferences

- **Show the math before changing code** — the user wants to verify numbers, not trust a diff.
- **Confirm before removing anything**; propose, then wait for the go-ahead.
- **Don't fabricate data.** If a source isn't available, say so.
- **Build to verify** after JSX changes (`npx vite build`).
- **Concise, bulleted answers** with only the essential info.

---

## Cheat sheet

```sh
# Daily refresh (full steps in DASHBOARD_GUIDE.md)
git pull --rebase
npm run pull-data
npm run build:nodata
git add . && git commit -m "data refresh" && git push

# Single steps
node scripts/pull-stripe.mjs
npm run pull-posthog            # -- --full for a rebuild
npm run ingest-signups
npm run ingest-framer
npm run build-aeo

# Clear a stale git lock
rm -f .git/index.lock .git/HEAD.lock

# Vite cache cruft (gitignored)
rm -f vite.config.js.timestamp-*.mjs
```

---

## Where to look in `beta_dashboard.jsx`

Search by name (line numbers drift):

- `VIEWS`, `readHashView`, `SHOW_AEO` — tabs and routing
- `GRAIN_PRESETS`, `RANGES`, `makeWindow`, `getModel`, `buildModel` — period filter and the metrics model
- `signupsIn`, `allUsersIn`, `PH_SIGNUP_CUTOVER`, `SIGNUP_COUNT_START` — sign up definitions
- `srGroup`, `selfReportedIn`, `AMP_PER_PERSON` — channel table
- `M.FRAMER`, `FramerVisitorsCard` — website visitors
- `PAYING`, `RETENTION`, `CYCLE_CREDITS` — paid, retained, credits
