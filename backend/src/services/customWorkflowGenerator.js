import { launchBrowser } from "../browser.js";
import { dismissBlockingOverlays } from "./formTester.js";
import { callGemini } from "./aiGemini.js";
import { getSiteProfile } from "./siteProfiler.js";

/**
 * Custom Workflow Generator
 *
 * User describes a workflow in natural language (e.g. "test the password reset flow").
 * We:
 *   1. Open the starting page in a real browser
 *   2. Capture a compact snapshot (visible buttons, inputs, links, key text)
 *   3. Look up the site profile (platform + page roles)
 *   4. Ask Gemini to produce a step list in our executor's format
 *   5. Return the steps. The caller persists them to `custom_workflows`.
 *
 * The generator does NOT execute the steps — execution is handled by the
 * standard template executor so self-healing, AI fallback, and diff tracking
 * all apply for free.
 */

const VALID_STEP_TYPES = new Set(["navigate", "click", "fill", "wait", "assert", "keypress"]);
const MAX_STEPS = 12;

async function capturePageSnapshot(url) {
  let browser = null;
  try {
    browser = await launchBrowser({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    try { await page.waitForLoadState("networkidle", { timeout: 4000 }); } catch {}
    await dismissBlockingOverlays(page);

    const snapshot = await page.evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
      const compact = (els, max, fn) =>
        Array.from(els).filter(visible).slice(0, max).map(fn);

      return {
        url: window.location.href,
        title: document.title,
        h1: clean(document.querySelector("h1")?.textContent || ""),
        buttons: compact(
          document.querySelectorAll("button, [role='button'], input[type='submit'], input[type='button']"),
          25,
          (el) => ({
            tag: el.tagName.toLowerCase(),
            text: clean(el.textContent || el.value || "").slice(0, 80),
            id: el.id || "",
            name: el.getAttribute("name") || "",
            type: el.getAttribute("type") || "",
            ariaLabel: el.getAttribute("aria-label") || "",
          })
        ),
        inputs: compact(
          document.querySelectorAll("input:not([type='hidden']), select, textarea"),
          25,
          (el) => ({
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute("type") || el.tagName.toLowerCase(),
            id: el.id || "",
            name: el.getAttribute("name") || "",
            placeholder: clean(el.getAttribute("placeholder") || ""),
            ariaLabel: el.getAttribute("aria-label") || "",
            label: clean(el.labels?.[0]?.textContent || ""),
            required: el.required || false,
          })
        ),
        links: compact(document.querySelectorAll("a[href]"), 20, (el) => ({
          text: clean(el.textContent || "").slice(0, 60),
          href: el.getAttribute("href") || "",
        })),
        bodyText: clean(document.body?.innerText?.slice(0, 1500) || ""),
      };
    });

    await ctx.close();
    return snapshot;
  } finally {
    if (browser) try { await browser.close(); } catch {}
  }
}

function normalizeStep(s, idx) {
  if (!s || typeof s !== "object") return null;
  const type = String(s.type || "").toLowerCase();
  if (!VALID_STEP_TYPES.has(type)) return null;

  const base = {
    id: s.id || `step-${idx + 1}`,
    type,
    description: s.description || "",
  };

  switch (type) {
    case "navigate":
      if (s.to && (s.to.urlPath || s.to.role || s.to.url)) {
        return { ...base, to: s.to };
      }
      if (s.url) return { ...base, to: { urlPath: s.url } };
      return null;
    case "click":
      if (!s.selector) return null;
      // No default waitAfter — the assert step polls aggressively (every 200ms
      // for 6s), so we want it to START as soon as possible to catch transient
      // success banners that appear and disappear within ~2 seconds.
      return { ...base, selector: s.selector, waitAfter: s.waitAfter ?? 0 };
    case "fill":
      if (!s.selector) return null;
      return { ...base, selector: s.selector, value: s.value || "" };
    case "keypress":
      return { ...base, selector: s.selector || null, key: s.key || "Enter", waitAfter: s.waitAfter ?? 0 };
    case "wait":
      return { ...base, duration: Math.max(200, Math.min(s.duration || 1000, 10000)) };
    case "assert":
      return { ...base, expect: s.expect || {} };
    default:
      return null;
  }
}

export async function generateCustomWorkflow({ siteId, goal, startUrl }) {
  if (!goal || !startUrl) throw new Error("goal and startUrl are required");

  const profile = await getSiteProfile(siteId);
  const snapshot = await capturePageSnapshot(startUrl);

  const prompt = `You are an expert web test engineer. Design a test workflow that achieves the user's goal on the given website.

USER GOAL: ${goal}

STARTING PAGE:
- URL: ${snapshot.url}
- Title: ${snapshot.title}
- H1: ${snapshot.h1}

SITE PROFILE (platform + known page roles for navigation):
${JSON.stringify({ platform: profile?.platform, pagesByRole: profile?.pages_by_role || {} }, null, 2)}

VISIBLE INTERACTIVE ELEMENTS ON THE STARTING PAGE:
Buttons: ${JSON.stringify(snapshot.buttons, null, 2)}
Inputs:  ${JSON.stringify(snapshot.inputs, null, 2)}
Links (first 20): ${JSON.stringify(snapshot.links, null, 2)}

Body text excerpt (first 1500 chars):
${snapshot.bodyText}

GENERATE a JSON array of test steps that accomplishes the user's goal. Each step MUST follow this schema:

  navigate: { "id": "...", "type": "navigate", "description": "...", "to": { "urlPath": "/some/path" } }
  click:    { "id": "...", "type": "click",    "description": "...", "selector": "CSS_SELECTOR", "waitAfter": 1500 }
  fill:     { "id": "...", "type": "fill",     "description": "...", "selector": "CSS_SELECTOR", "value": "what to type" }
  keypress: { "id": "...", "type": "keypress", "description": "...", "selector": "CSS_SELECTOR", "key": "Enter" }
  wait:     { "id": "...", "type": "wait",     "description": "...", "duration": 1500 }
  assert:   { "id": "...", "type": "assert",   "description": "...", "expect": { "urlContains": "..." } }
             (or expect.textContains: "...")

REQUIRED STEP STRUCTURE FOR ANY FORM-BASED GOAL:
1. navigate to the starting page (MUST be first if not already there)
2. fill / select all needed inputs
3. EXPLICIT submit step (type=click on submit button, or type=keypress with key=Enter) — DO NOT skip this. A workflow without a submit step will type into fields and then immediately check for success, which fails because the form never actually submitted.
4. wait (1500-3000ms) for response
5. assert success

CRITICAL — UNIVERSAL ASSERTIONS:
For assert step's "textContains", use SHORT, UNIVERSAL substrings — NOT site-specific success copy.
  GOOD: "subscribed", "thank you", "success", "submitted", "received", "welcome", "logout"
  BAD:  "You have been successfully subscribed!" — this matches only one site's exact copy
The shorter the substring, the more sites it works on. Aim for 1–3 words max.

RULES:
- Use REAL selectors visible in the elements above. NEVER make up a selector you can't see in the snapshot.
- Selector priority (use the first that uniquely identifies the element):
    1. #id when the id is present and unique
    2. [data-qa="..."] / [data-testid="..."] when present — these are the most stable
    3. Combined attribute selectors like \`input[name="email"][type="email"]\` to disambiguate
    4. Form-scoped selectors like \`form[action*="login"] input[name="email"]\` when two forms on the same page share field names
    5. Text-based like \`button:has-text("Sign Up")\` as a last resort
- For href-based selectors on links, prefer SUBSTRING match (\`a[href*="..."]\`) over EXACT match (\`a[href="..."]\`). URLs in href attributes may be URL-encoded (':' → '%3A'), absolute vs relative, or have trailing slashes. Substring match handles all these variants. Example: \`a[href*="Wikipedia:Contents"]\` instead of \`a[href="/wiki/Wikipedia:Contents"]\`.
- NEVER use :nth-of-type or :nth-child unless you have no other option — they're fragile.
- Use realistic test data: test@example.com, TestPass123!, John Doe, +1 555 123 4567, etc.
- Steps should be small and atomic — one action each.
- ALWAYS end with an assert step that verifies success (URL change, success message text, etc.).
- For "assert" with textContains, use words you actually see in the snapshot below OR universal success phrases ("success", "thank you"). Avoid quoting product copy you're guessing at.
- Maximum ${MAX_STEPS} steps. Fewer is better.
- For navigate steps, use urlPath relative to the site root (e.g. "/login" not the full URL).
- If the goal isn't possible from the starting page (e.g. you need to log in first), still produce best-effort steps and add an assert that documents what success looks like.

Respond with ONLY this JSON (no markdown fences, no commentary):
{
  "steps": [ /* step objects */ ]
}`;

  const response = await callGemini(prompt, null);

  let parsed = null;
  try {
    parsed = JSON.parse(response);
  } catch {
    const m = response.match(/\{[\s\S]*\}/);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch {}
    }
  }
  if (!parsed || !Array.isArray(parsed.steps)) {
    throw new Error("AI did not return a valid step list");
  }

  const steps = parsed.steps
    .map((s, i) => normalizeStep(s, i))
    .filter(Boolean)
    .slice(0, MAX_STEPS);

  if (steps.length === 0) {
    throw new Error("AI produced 0 valid steps");
  }

  return { steps, snapshot: { url: snapshot.url, title: snapshot.title } };
}
