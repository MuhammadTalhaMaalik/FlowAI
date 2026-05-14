# FlowAI

**AI-Powered Automated Flow Testing and Optimization Tool**

FlowAI crawls any website, detects what user journeys it supports (login, signup, checkout, search, contact, etc.), executes them in a real browser, and tracks the outcomes across runs so you can see exactly what broke, what got fixed, and what drifted between deployments. It's built around the idea of *self-healing regression tracking*: every run persists snapshots of each tested entity (forms, buttons, workflows, links, pages); the next run diffs against those snapshots and surfaces drift as actionable signal.

---

## Table of contents

1. [Capabilities](#capabilities)
2. [Architecture overview](#architecture-overview)
3. [Prerequisites](#prerequisites)
4. [Getting started](#getting-started)
5. [How to use it](#how-to-use-it)
6. [API reference](#api-reference)
7. [Key design decisions](#key-design-decisions)
8. [Troubleshooting](#troubleshooting)
9. [Project structure](#project-structure)

---

## Capabilities

| Module | What it does |
|---|---|
| **Intelligent crawler** | BFS crawl of one domain with regex-based skip patterns (no `/admin`, no `/logout`, etc.), page-type quotas (max 2 product pages, etc.), locale-aware deduplication. |
| **Site profiler** | Detects platform (Shopify, WooCommerce, Magento, BigCommerce, generic) via DOM heuristics. Uses Gemini Flash to classify every crawled page by role (home, category, product, cart, checkout, account, contact, info, search, blog). One Gemini call per site, cached for 7 days. |
| **Form testing** | Extracts every form, asks Groq for realistic fill values, fills + submits, asks Groq to judge pass/fail/inconclusive. Handles cookie banners, validation retries (up to 2 AI-suggested correction rounds), file inputs, selects, checkboxes/radios. |
| **Button testing** | Finds standalone clickable elements outside forms; for each, captures before/after state (URL, title, body text, scroll position, DOM mutations, popup opens); marks pass if anything changed. Handles `mailto:`/`tel:` auto-pass. |
| **Workflow templates** | Declarative step lists per platform. Shopify, WooCommerce, and a generic library use semantic selectors (`data-qa`, `data-testid`, form-action-scoped, text-based) that work across most storefronts. Templates: reach-checkout, search, login, signup, login+checkout, register+checkout. |
| **AI workflow discovery** | After templates, Gemini analyzes the site profile and proposes any additional workflows that aren't templated (password reset, newsletter, account view, etc.) using common URL conventions. |
| **Custom workflows** | User describes a goal in plain English. Gemini analyzes the starting page DOM and generates a step list. Editable in a preview dialog. Saved per site. |
| **Self-healing executor** | Templated steps reference *strategies* (named lookups like `addToCart`). At runtime: try platform library → try generic library → ask Gemini Flash for a fallback selector. Capped at 3 AI calls per workflow. Captures the working selector each run. |
| **Diff engine** | After each tracked run, diffs every entity_result against the previous run for the same entity. Emits `regressed` / `fixed` / `selector_changed` / `fields_added` / `fields_removed` / `submit_changed` / `new` / `gone` change rows. |
| **Bug prioritization** | Scores failures by `severity × impact × log(frequency)`. Severity from entity kind + status. Impact from URL pattern (checkout = 10, contact = 7, etc.). Auto-resolves bugs when their entity flips back to passing. |
| **Reports** | Export any run as HTML, PDF, or CSV. PDF uses Playwright's built-in PDF generation against the same HTML template. |
| **Multi-account credentials** | Optional per-site email/password. Auth templates substitute real credentials when available; otherwise generate random test data and save them after a successful signup for later runs. |
| **Multi-key Gemini rotation** | Comma-separated `GOOGLE_API_KEY` rotates through up to 5 Google account keys. On 429 (free-tier 20 RPD per key) we fall back to the next key automatically. |

---

## Architecture overview

```
┌──────────────────────────────────────────────────────────────────┐
│  Frontend (Vite + React + TS, port 8080)                         │
│  flowlens-interface/                                              │
│                                                                   │
│  Pages: Dashboard · FlowGenerator (Testing Center)               │
│         SelfHealing (changes) · BugPrioritization · Reports       │
│  Proxies /api → http://localhost:5001                            │
└──────────────────────────────────────────────────────────────────┘
                              │ JSON over HTTP
                              ▼
┌──────────────────────────────────────────────────────────────────┐
│  Backend (Node.js + Express, port 5001)                           │
│  backend/                                                          │
│                                                                   │
│  Orchestrator (runOrchestrator.js)                                │
│   ├─ crawler.js          (Playwright BFS)                         │
│   ├─ siteProfiler.js     (Gemini Flash classify)                  │
│   ├─ formTester.js       (Groq fill + submit + judge)             │
│   ├─ buttonTester.js     (click + observe)                        │
│   ├─ workflowDiscovery.js (templates + AI)                        │
│   │   ├─ workflowTemplates.js (selector libraries + templates)    │
│   │   └─ templateExecutor.js  (step engine + AI fallback)         │
│   ├─ customWorkflowGenerator.js (Gemini → step list)              │
│   ├─ linkTester.js       (HEAD/GET status checks)                 │
│   ├─ performanceTester.js (Core Web Vitals)                       │
│   ├─ responsiveTester.js (3 viewports + screenshots)              │
│   ├─ diffEngine.js       (regression detection)                   │
│   ├─ bugScorer.js        (severity × impact × frequency)          │
│   └─ reportBuilder.js    (HTML / PDF / CSV)                       │
└──────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────┐
│  Supabase (Postgres + Auth, free tier)                            │
│                                                                   │
│  Tables:                                                          │
│   sites           (one row per domain)                            │
│   site_profiles   (platform + roles, one per site)                │
│   runs            (one row per tracked run)                       │
│   entities        (stable identity per tested thing)              │
│   entity_results  (one per entity per run, with snapshot)         │
│   changes         (diff rows between runs)                        │
│   bugs            (deduplicated, scored failures)                 │
│   custom_workflows (user-saved workflows)                         │
└──────────────────────────────────────────────────────────────────┘
                              ▲
                              │
                ┌─────────────┴─────────────┐
                │                            │
        ┌───────┴────────┐         ┌────────┴─────────┐
        │  Groq (free)   │         │ Gemini Flash     │
        │  llama-3.3-70b │         │ (up to 5 keys)   │
        │  Form testing  │         │ Site profile,    │
        │  Form analysis │         │ workflow gen,    │
        └────────────────┘         │ AI fallback      │
                                    └──────────────────┘
```

---

## Prerequisites

- **Node.js 18+** (tested on Node 20)
- **A modern browser** (Chromium is auto-installed by Playwright)
- **A Supabase account** (free tier is fine — https://supabase.com)
- **A Groq API key** (free at https://console.groq.com/keys)
- **At least one Google Cloud project with the Generative Language API enabled** (free at https://aistudio.google.com/apikey) — up to 5 keys recommended

You'll also need ~600 MB free disk space (Playwright's Chromium binary is ~150 MB; node_modules adds the rest).

---

## Getting started

### 1. Clone and install

```bash
git clone <repo-url>
cd FlowAI

# Backend
cd backend
npm install
npx playwright install chromium

# Frontend
cd ../flowlens-interface
npm install
```

### 2. Create a Supabase project

1. Sign in at https://supabase.com, create a new project. Region close to you (e.g. `ap-south-1` for South Asia).
2. Once it's `ACTIVE_HEALTHY`, open the SQL editor.
3. Paste and run the migration in `backend/migrations/001_initial.sql` (or copy the SQL from below) to create all tables.

<details>
<summary>Full schema (click to expand)</summary>

```sql
-- Sites
create table public.sites (
  id          bigserial primary key,
  base_url    text not null unique,
  name        text,
  credentials jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

-- Site profiles (platform + role classifications)
create table public.site_profiles (
  id                bigserial primary key,
  site_id           bigint not null references public.sites(id) on delete cascade,
  platform          text not null default 'unknown',
  platform_score    integer not null default 0,
  platform_signals  jsonb not null default '{}'::jsonb,
  classifications   jsonb not null default '[]'::jsonb,
  pages_by_role     jsonb not null default '{}'::jsonb,
  selectors         jsonb not null default '{}'::jsonb,
  generated_at      timestamptz not null default now(),
  unique (site_id)
);
create index on public.site_profiles (platform);

-- Runs
create table public.runs (
  id           bigserial primary key,
  site_id      bigint not null references public.sites(id) on delete cascade,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text not null default 'running',
  trigger      text,
  summary      jsonb not null default '{}'::jsonb
);
create index on public.runs (site_id, started_at desc);

-- Entities (persistent identity per tested thing)
create table public.entities (
  id                 bigserial primary key,
  site_id            bigint not null references public.sites(id) on delete cascade,
  kind               text not null,
  key                text not null,
  url                text,
  label              text,
  first_seen_run_id  bigint references public.runs(id) on delete set null,
  last_seen_run_id   bigint references public.runs(id) on delete set null,
  created_at         timestamptz not null default now(),
  unique (site_id, kind, key)
);
create index on public.entities (site_id, kind);

-- Per-entity results per run
create table public.entity_results (
  id              bigserial primary key,
  run_id          bigint not null references public.runs(id) on delete cascade,
  entity_id       bigint not null references public.entities(id) on delete cascade,
  status          text not null,
  reason          text,
  snapshot        jsonb not null default '{}'::jsonb,
  screenshot_path text,
  duration_ms     integer,
  created_at      timestamptz not null default now(),
  unique (run_id, entity_id)
);
create index on public.entity_results (entity_id, created_at desc);
create index on public.entity_results (run_id, status);

-- Diff rows
create table public.changes (
  id              bigserial primary key,
  run_id          bigint not null references public.runs(id) on delete cascade,
  entity_id       bigint not null references public.entities(id) on delete cascade,
  prev_result_id  bigint references public.entity_results(id) on delete set null,
  curr_result_id  bigint references public.entity_results(id) on delete set null,
  change_type     text not null,
  detail          jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now()
);
create index on public.changes (run_id, change_type);

-- Prioritized bugs
create table public.bugs (
  id                 bigserial primary key,
  site_id            bigint not null references public.sites(id) on delete cascade,
  signature          text not null,
  kind               text not null,
  title              text not null,
  url                text,
  severity           text not null default 'medium',
  severity_weight    integer not null default 5,
  impact_weight      integer not null default 5,
  occurrences        integer not null default 1,
  priority_score     numeric not null default 0,
  status             text not null default 'open',
  first_seen_run_id  bigint references public.runs(id) on delete set null,
  last_seen_run_id   bigint references public.runs(id) on delete set null,
  detail             jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (site_id, signature)
);
create index on public.bugs (site_id, status, priority_score desc);

-- bugs.updated_at trigger
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
create trigger bugs_touch_updated_at
before update on public.bugs
for each row execute function public.touch_updated_at();

-- Custom workflows
create table public.custom_workflows (
  id                bigserial primary key,
  site_id           bigint not null references public.sites(id) on delete cascade,
  name              text not null,
  goal              text not null,
  start_url         text,
  steps             jsonb not null default '[]'::jsonb,
  last_status       text,
  last_executed_at  timestamptz,
  last_run_id       bigint references public.runs(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index on public.custom_workflows (site_id);
```

</details>

### 3. Create `backend/.env`

```dotenv
PORT=5001

# Groq (free at https://console.groq.com/keys)
GROQ_API_KEY=gsk_...
GROQ_MODEL=llama-3.3-70b-versatile

# Gemini — comma-separated list of keys (one per Google account)
# Get keys at https://aistudio.google.com/apikey
# Each free-tier key gets 20 requests/day on gemini-2.5-flash
GOOGLE_API_KEY=AIza...,AIza...,AIza...
GEMINI_MODEL=gemini-2.5-flash

# Supabase
SUPABASE_URL=https://<your-project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service_role JWT or sb_secret_...>
```

The `SUPABASE_SERVICE_ROLE_KEY` is found at `Settings → API → service_role` in the Supabase dashboard.

### 4. Run

```bash
# Backend (from /backend)
npm run dev

# Frontend (from /flowlens-interface, in another terminal)
npm run dev
```

Open http://localhost:8080.

---

## How to use it

### 1. Run a tracked test

1. Click **Crawl & Detect** in the sidebar.
2. Paste a URL into the input.
3. Click **Run & Track** (the purple button). FlowAI will:
   - Crawl the site
   - Profile the platform + page roles
   - Test forms, buttons, workflows, links, performance, responsive
   - Persist results to Supabase
   - Diff vs. the previous run
   - Score bugs
4. Wait 3–8 minutes (depends on site size).
5. The Testing Center auto-populates with results.

### 2. Browse the Workflows tab

After a tracked run, the Workflows tab shows:
- **Templates** applicable to the detected platform (Shopify / Woo / generic)
- **AI-discovered** workflows (login, signup, password reset, contact, etc.) — generated via Gemini at preview time

Each card has two buttons:
- **Preview / Edit** — opens a dialog showing every step. Editable.
- **Run** — executes with current values.

Click **Refresh** to re-discover (re-runs the Gemini classification).

### 3. Provide site credentials (optional)

If you have a real account on the site you're testing:

1. Open the Workflows tab.
2. Scroll to the **Site credentials (optional)** card.
3. Fill in email, password, and (optionally) display name.
4. Click **Save credentials**.

Auth templates will now use your real credentials. The Workflows list also swaps from signup-based to login-based variants (since login is more reliable than fighting captcha on signup).

### 4. View regressions

Sidebar → **Self-Healing**. Pick a run from the dropdown. You'll see:
- Regressed entities (was passing, now failing)
- Fixed entities (was failing, now passing)
- Structural drift (selectors changed, fields added/removed)
- New entities (first time seen)
- Gone entities (didn't appear this run)

### 5. View bugs

Sidebar → **Bug Priority**. Failures from all your runs, ranked by severity × impact × frequency. Filter by status (open/resolved/ignored), severity, or entity kind. Click **Resolve** to mark a bug closed.

### 6. Export reports

Sidebar → **Reports**. Every tracked run can be exported as:
- **HTML** (opens in browser, full styled report)
- **PDF** (downloads a clean A4 PDF)
- **CSV** (flat rows for spreadsheet analysis)

---

## API reference

### Tracked runs

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/runs` | Start a tracked run. Body: `{ url, maxPages?, trigger? }`. Returns `{ runId, siteId, summary }`. |
| `GET` | `/api/runs` | List the 50 most recent runs. |
| `GET` | `/api/runs/:id` | Run detail + parent site. |
| `GET` | `/api/runs/:id/results` | Every entity_result for the run. |
| `GET` | `/api/runs/:id/changes` | Grouped diff rows. |
| `GET` | `/api/runs/:id/center-data` | Reshaped data for Testing Center pre-population. |
| `GET` | `/api/runs/:id/report.html` | Rendered HTML report. |
| `GET` | `/api/runs/:id/report.pdf` | PDF download. |
| `GET` | `/api/runs/:id/report.csv` | CSV download. |

### Workflows

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/sites/:id/workflows/discover` | Unified list of templated + AI-discovered workflows. |
| `POST` | `/api/sites/:id/workflows/run-discovered` | Execute a workflow (generates steps lazily if missing). |
| `GET` | `/api/sites/:id/workflows` | List saved custom workflows. |
| `POST` | `/api/sites/:id/workflows/generate` | Generate steps from a goal + start URL. |
| `POST` | `/api/sites/:id/workflows` | Save a custom workflow. |
| `PATCH` | `/api/workflows/:id` | Update a saved workflow. |
| `DELETE` | `/api/workflows/:id` | Delete a saved workflow. |
| `POST` | `/api/workflows/:id/execute` | Run a saved workflow. |

### Bugs

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/bugs?status=&severity=&kind=&siteId=` | Filtered, priority-sorted list. |
| `GET` | `/api/bugs/:id` | Single bug. |
| `POST` | `/api/bugs/:id/resolve` | Manually resolve. |
| `POST` | `/api/bugs/:id/ignore` | Mute as false positive. |

### Sites + credentials

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/sites` | List sites with profile previews. |
| `GET` | `/api/sites/:id/profile` | Site profile (platform, roles, selectors). |
| `GET` | `/api/sites/:id/credentials` | Stored credentials for a site. |
| `PATCH` | `/api/sites/:id/credentials` | Save credentials. |

### Health + debug

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | DB connection check. |
| `GET` | `/api/debug/db` | Table counts + recent rows. |
| `POST` | `/api/debug/cleanup-legacy-bugs` | One-shot cleanup for old-format bugs. |

---

## Key design decisions

### Why a hybrid template + AI approach for workflows?

A pure AI agent (think → act → observe loop) is **non-deterministic** — every run picks slightly different steps. That destroys our regression-detection story. Templates are deterministic but only cover known patterns. The hybrid wins both:

- **Templates** for known platforms and common flows (Shopify checkout, generic search) — fast, predictable, regression-friendly.
- **Generic selector library** as a second layer for any unknown platform — text-based and structural selectors that hold across most storefronts.
- **AI fallback** (capped at 3 calls per workflow) when both libraries miss — lets one or two surprise selectors not kill the whole flow.

### Why store entity_results instead of raw runs?

Self-healing isn't about a single run — it's about *comparing runs*. An `entity` is a stable identity for one tested thing (the contact form, the "Add to Cart" button on /products, the /api/login link). The same entity gets multiple `entity_result` rows across runs. The diff engine compares them to surface what changed.

### Why are forms tested separately from workflows?

Forms are atomic (fill → submit → judge). Workflows are multi-step journeys. Forms use Groq (cheap, fast) for fill values and pass/fail judgment. Workflows use Gemini (better reasoning) for discovery and step generation.

### Why Groq + Gemini both?

Groq: free, fast (~500 tokens/s), 30 RPM on llama-3.3-70b. Perfect for the high-frequency low-stakes form-fill plans.
Gemini: free 1500 RPD/key for 2.5 Flash, 1M token context. Perfect for site-wide page classification (one batched call per site) and reasoning-heavy workflow planning.

### Why multi-key Gemini rotation?

Gemini Flash's free tier is **20 requests/day per project key**. One key would be exhausted within a single demo. We rotate through up to 5 keys (5 Google accounts), automatically falling over on 429.

---

## Troubleshooting

### `Server not found` from Supabase MCP / SQL editor
Network blip on Supabase's side. Refresh and retry. Tables are still there.

### `Executable doesn't exist at ...\headless_shell.exe`
Playwright 1.49+ uses a separate `headless_shell` binary. We work around this with an explicit `executablePath` pointing at the chromium you already have. If you see this error, run `npx playwright install chromium` from `backend/`.

### `Gemini Quota exceeded` (429)
You've hit 20 requests/day on a key. With 5 keys you'd get ~100/day. Add more keys, or wait for the daily reset (midnight Pacific). The system already rotates and surfaces "quota" as a per-card badge.

### `chrome-error://chromewebdata/` URL in verify step
The site blocked the previous submission (typically a WAF or anti-bot check) or returned an invalid redirect. Not a bug in FlowAI — a real product finding. Try the same workflow on a different site to confirm.

### Page goes blank in the frontend after a run
Hard reload. If it persists, check the browser console for a runtime error and the network tab for a 500 on a center-data request.

### `npm run dev` says port already in use
Kill the orphan: `lsof -ti:5001 | xargs kill -9` (mac/linux) or `Get-Process node | Stop-Process` (PowerShell).

---

## Project structure

```
FlowAI/
├── backend/
│   ├── .env                 # secrets (not committed)
│   ├── package.json
│   ├── screenshots/         # captured per responsive test (gitignored)
│   └── src/
│       ├── index.js         # Express app + all routes
│       ├── db.js            # Supabase service-role client
│       ├── browser.js       # Playwright launcher + dialog handler
│       └── services/
│           ├── crawler.js
│           ├── siteProfiler.js
│           ├── formTester.js
│           ├── buttonTester.js
│           ├── linkTester.js
│           ├── performanceTester.js
│           ├── responsiveTester.js
│           ├── workflowTemplates.js
│           ├── templateExecutor.js
│           ├── workflowDiscovery.js
│           ├── customWorkflowGenerator.js
│           ├── workflowDetection.js
│           ├── workflowEngine.js          # legacy (still used as AI fallback)
│           ├── runStore.js                # entity/run/result persistence
│           ├── diffEngine.js
│           ├── bugScorer.js
│           ├── reportBuilder.js
│           ├── credentialHelper.js
│           ├── aiClient.js                # Groq wrapper
│           └── aiGemini.js                # Gemini multi-key wrapper
└── flowlens-interface/
    ├── package.json
    ├── vite.config.ts       # proxies /api → :5001
    └── src/
        ├── App.tsx          # router
        ├── components/      # shared (sidebar, theme toggle, etc.)
        └── pages/
            ├── Login.tsx
            ├── Dashboard.tsx
            ├── FlowGenerator.tsx     # Testing Center (the main page)
            ├── SelfHealing.tsx       # Changes dashboard
            ├── BugPrioritization.tsx
            ├── Reports.tsx
            └── Settings.tsx
```

See [TESTING.md](TESTING.md) for the test plan, test cases, and recorded test results.

---

## License

FYP project — National University of Computer and Emerging Sciences, Islamabad. Session 2022–2026.

Team: Muhammad Talha Maalik · Ahmed Waseem · Safi Altaf
Supervised by Dr. Asif Muhammad.
