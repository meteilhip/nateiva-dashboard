# AUDIT PACKAGE — Nateiva Sales Dashboard (Nateiva Analytics)

*Standing review package for this application, set by the owner (Dec 5, 2026). Any AI asked to review or audit this app works from this file: it states what the app is, the owner's review rules, the exact step-by-step audit procedure, and the feature checklist to verify. Keep it current — see section 5.*

## 1. What this app is

The Nateiva sales intelligence dashboard: the team's tool for tracking school sales, follow-ups, territories and the 2027 campaign across Cameroon — map and list views over the schools directory, follow-up tracking with backend sync, claim requests for schools, and per-user access. A plain team tool (no opening animation, by the owner's decision). It also hosts the shared 'We've moved' notice page (moved.html) that every old Vercel link routes through.

- **Live front door:** https://nateiva-dashboard.pages.dev — verified answering HTTP 200 on Dec 5, 2026. Its data path is the `/napi/*` Pages proxy to the sale-analytic API — part of the front door and checked with it. The notice page is served at https://nateiva-dashboard.pages.dev/moved.html.
- **Version:** No single version string; the dashboard is identified by its live build. The auditor records the build/date observed and confirms the served files match the repository's main (the generated data files — nateiva-geo.generated.js, nateiva-live-data.generated.js, nateiva-schools-directory.generated.js — must be the current ones).
- **Sign-in:** Dashboard login against the sale-analytic backend (NATEIVA_SALE_ANALYTIC_BACKEND.md); on login the browser uploads local follow-ups/invited users/access overrides, then refreshes from backend bootstrap data. Roles include SuperAdmin (claim decisions). No credentials are recorded in this package.
- **Repository:** meteilhip/nateiva-dashboard (this file lives at `docs/AUDIT-PACKAGE.md` on `main`).
- **Read first:** `NATEIVA_SALE_ANALYTIC_BACKEND.md` in this repo (backend identity, sync rule, 2027 campaign endpoints).

## 2. The owner's review rules (binding on every audit)

These rules come from the owner of Nateiva and override any habit or default an auditor brings with them.

### (a) Source rule — verify against the thing itself
Never state a fact from a look-alike signal. Every claim in an audit must be checked against its own source record — the specific screen, record, file or live page the claim is about — before it is stated as fact. Adjacent evidence (same day, similar name, expected timing, a related record) is a lead, not proof. If the source itself does not confirm a claim, write **"unconfirmed"** and state what was actually checked instead of filling the gap with the plausible answer.

### (b) Granular — bottom by bottom, no sampling
Walk every screen, every tab and every button **one by one, in fresh state**. A dead button is a failure. There are no sampling shortcuts on interactive elements: if it can be tapped, clicked, opened, submitted or closed, the audit does it and records what happened.

### (c) Zero friction standard
The goal for every Nateiva app is zero to near-zero friction for its users. Every point of friction — an extra step, a confusing label, a slow response, a control that needs two tries, anything a user must guess at — is recorded as a finding, however small.

### (d) Front door rule
Verify what a visitor actually **sees** at the live address, not just what the code says. For anything moved to a different site/platform/host, verify BOTH sides: (1) the code underneath — the deployed build is the latest version from its source; and (2) the front door — the homepage/entry page a visitor lands on, entry rewrites or proxies, and the data paths the front door depends on. A matching build hash does NOT prove the front door matches.

### (e) Intro / opening rule (where the app has an opening animation)
Check the opening first, frame by frame, on the **live served file**: the animation starts at 0.0 — the very first frame is the animation itself, already in motion; NOTHING shows before it (no logo, no static image, no black screen, no blank gap while loading). The closing frame must be the complete logo, flat and facing the viewer — not stopped halfway at an angle.

### (f) Fix guardrails — auditors report and propose; they do not restructure
Fixes are never part of an audit run unless the owner orders them separately. When fixes are proposed: never restructure what exists — dependencies, structure, formatting, foundations and process flow stay; fixes are in place, smallest change; follow the PRD and the process map as implemented. The process map (and any dependency/structure/foundation) changes ONLY with the owner's explicit authorisation, and BEFORE asking, the owner must be shown an impact table: what changes → what it touches → what else depends on it → what could stop working as it used to / as expected.

### (g) Report format
Blunt verdict first, then the evidence behind it: per item, what was tapped/opened and what actually happened. End with an explicit list of what could NOT be verified and why. Never present a look-alike signal as a verified result.

### (h) End to end — A to Z
An audit is done only when the whole chain was walked and the result verified where the user actually sees it. If the audit stops at a gate (a login the auditor cannot pass, a role the auditor cannot obtain), say plainly which step it stopped on and what is needed to continue — never leave a partial audit looking complete.

## 3. Step-by-step audit procedure

An auditor with no prior knowledge of this app executes these steps in order, recording evidence for each.

1. Open the front door (https://nateiva-dashboard.pages.dev). Confirm the dashboard loads (not the moved-notice, not an error) and its data loads with it — check the /napi/* proxy answers.
2. Notice page check: open https://nateiva-dashboard.pages.dev/moved.html (and via an old Vercel hostname) — it must show the bilingual 'We've moved' notice, the full new address, the save-the-new-address wording, a Continue button, and auto-continue after ~8 seconds, preserving the path/query; only *.pages.dev hosts may be accepted as targets.
3. Sign in. Verify the login sync: local follow-ups/invited users/access overrides upload, then the dashboard refreshes from backend bootstrap data (per NATEIVA_SALE_ANALYTIC_BACKEND.md).
4. Walk every pane/tab one by one (rule 2b): schools directory and map (Leaflet) — every marker and list row opens the right school; search/filters return the schools they should (cross-check counts against the directory source).
5. Follow-ups: create, edit and complete a follow-up; confirm it persists across reload and re-login (backend, not only localStorage). Note the server lock: follow-ups on a claimed school are refused (403 SCHOOL_LOCKED) once the 2027 campaign lock applies.
6. 2027 campaign pane (nateiva-2027.js): priority list, exclusive attribution, GPS + telemetry in note metadata, year-over-year steering — verify each against the backend claim data.
7. Claims: submit a school claim request; as SuperAdmin, decide a request (approve/refuse) and confirm the decision and the lock take effect.
8. Access management: invited users and access overrides behave per role; a restricted user must not see SuperAdmin functions.
9. PWA behaviour (manifest.webmanifest, sw.js): installs; reloads show current data, not stale cache.

**Universal closing steps (every audit):**
- Repeat the core flows at phone widths **250px** and **390px**: no overflow, no overlap, no tappable element outside the visible window, no text cut off.
- Submit every form once with valid data and once with invalid/empty data: error states must be clear and recoverable; empty states must explain themselves.
- Cross-check every count, total and figure shown against its source screen or record (source rule, section 2a) — never accept a number because a similar screen showed it.
- Note response times and any lag, freeze or jank as friction findings (section 2c).
- Where the app has an opening/intro, verify it on the live served file per section 2e.

## 4. App-specific checklist

Every feature of this app, to be verified one by one (section 2b). Tick an item only on evidence from its own screen/record.

- [ ] **Front door + /napi proxy** — working means: the dashboard and its live data load at nateiva-dashboard.pages.dev.
- [ ] **'We've moved' notice (moved.html)** — working means: bilingual notice, full new address, save-the-address wording, Continue + ~8s auto-continue, path/query preserved, *.pages.dev targets only.
- [ ] **Login + sync** — working means: sign-in uploads local data then refreshes from backend bootstrap; nothing entered locally is lost.
- [ ] **Schools directory & map** — working means: every school in the list/map opens its own record; counts match the directory source.
- [ ] **Follow-ups** — working means: create/edit/complete persist on the backend across devices; claimed-school lock (403 SCHOOL_LOCKED) enforced.
- [ ] **2027 campaign pane** — working means: priority list, exclusive attribution, GPS/telemetry notes and YoY steering reflect the real claim data.
- [ ] **Claim requests** — working means: a user can request a school; a SuperAdmin decision takes effect and locks the school.
- [ ] **Access & roles** — working means: invited users/access overrides work; restricted roles cannot reach SuperAdmin functions.
- [ ] **PWA** — working means: installs and never serves stale data on reload.

## 5. Keeping this package current (standing rule)

**Any change that adds, removes or alters a feature of this app updates this file in the same commit or pull request** — the checklist in section 4 and the procedure in section 3 must describe the app as it now is, not as it was. An audit that finds this checklist stale (features missing, renamed, or no longer present) must say so in its verdict, and updating the package then becomes part of that audit's findings.

## 6. Audit results log

Future audits append one row per audit. Do not rewrite earlier rows.

| Date | Auditor | Version audited | Verdict | Report location |
|---|---|---|---|---|
| | | | | |
