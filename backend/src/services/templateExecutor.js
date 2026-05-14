import { launchBrowser, attachDialogHandler } from "../browser.js";
import { selectorLibraryFor, GENERIC_LIBRARY } from "./workflowTemplates.js";
import { dismissBlockingOverlays } from "./formTester.js";
import { callGemini } from "./aiGemini.js";

/**
 * Template Executor
 *
 * Runs a declarative workflow template against a live site, using:
 *   1. The site profile (for role → URL lookups)
 *   2. The per-platform selector library (for strategy → selector union lookups)
 *   3. A constrained AI fallback (Gemini Flash, capped at 3 calls per workflow)
 *      when nothing else resolves a target
 *
 * Records each step's outcome and returns a workflow result compatible with
 * the existing entity_results schema (so the orchestrator can persist it as
 * kind='workflow').
 */

const MAX_AI_FALLBACKS = 3;
const NAV_TIMEOUT = 30000;

function urlFor(role, profile) {
  const entry = profile?.pages_by_role?.[role];
  if (entry?.url) return entry.url;
  return null;
}

function resolveNavigation(stepTo, profile, baseUrl) {
  if (!stepTo) return null;
  // Try in order of preference:
  //   1. primary role  →  2. primary urlPath  →  3. fallback role  →  4. fallback urlPath
  // First non-null URL wins. This lets templates declare a chain like
  //   to: { role: "account", urlPath: "/signup", fallback: { urlPath: "/login" } }
  // and gracefully degrade.
  const candidates = [];
  if (stepTo.role) {
    const u = urlFor(stepTo.role, profile);
    if (u) candidates.push(u);
  }
  if (stepTo.urlPath) {
    try { candidates.push(new URL(stepTo.urlPath, baseUrl).toString()); } catch {}
  }
  if (stepTo.fallback?.role) {
    const u = urlFor(stepTo.fallback.role, profile);
    if (u) candidates.push(u);
  }
  if (stepTo.fallback?.urlPath) {
    try { candidates.push(new URL(stepTo.fallback.urlPath, baseUrl).toString()); } catch {}
  }
  if (stepTo.url) {
    candidates.push(stepTo.url);
  }
  return candidates[0] || baseUrl;
}

async function tryStrategy(page, selectorList) {
  if (!selectorList || selectorList.length === 0) return null;
  for (const sel of selectorList) {
    try {
      const handle = await page.$(sel);
      if (handle) {
        const visible = await handle.isVisible().catch(() => true);
        if (visible) return { handle, selector: sel };
      }
    } catch {
      // selector invalid, skip
    }
  }
  return null;
}

/**
 * Click common hamburger / sidebar toggles to reveal nav items that are
 * hidden by default (collapsed sidebars, mobile menus, dropdowns). Used when
 * the click step can't find a visible element matching its strategy — these
 * targets are often present in DOM but tucked away.
 *
 * Returns true if it clicked any opener.
 */
async function tryRevealHiddenMenus(page) {
  try {
    const result = await page.evaluate(() => {
      // Combined heuristics for "menu open" controls across major UI libraries
      // (Material, Bootstrap, Wikipedia's Vector, generic site nav, etc.).
      const candidates = Array.from(
        document.querySelectorAll([
          'button[aria-label*="menu" i]:not([aria-expanded="true"])',
          'button[aria-label*="navigation" i]:not([aria-expanded="true"])',
          'button[aria-controls]:not([aria-expanded="true"])',
          'button[aria-haspopup="menu"]:not([aria-expanded="true"])',
          '[class*="hamburger" i]',
          '[class*="menu-toggle" i]',
          '[class*="sidebar-toggle" i]',
          '[class*="nav-toggle" i]',
          'button[data-toggle="dropdown"]',
          'button[data-bs-toggle="dropdown"]',
          // Wikipedia Vector skin: the sidebar uses a checkbox input as the toggle
          'input[type="checkbox"][id*="menu" i]',
          'input[type="checkbox"][id*="dropdown" i]',
          // Generic <details> elements work as native disclosure widgets
          'details:not([open]) > summary',
        ].join(", "))
      );
      let clicked = 0;
      for (const el of candidates.slice(0, 4)) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        try {
          // Checkboxes need to be toggled; their associated label is what's visible
          if (el.tagName === "INPUT" && el.type === "checkbox") {
            const label = el.id ? document.querySelector(`label[for="${el.id}"]`) : null;
            if (label) { label.click(); clicked++; continue; }
            el.click();
            clicked++;
          } else {
            el.click();
            clicked++;
          }
        } catch {}
      }
      return clicked;
    });
    if (result > 0) {
      console.log(`[Template]   revealed ${result} hidden menu(s) before retry`);
      await page.waitForTimeout(500);
      return true;
    }
  } catch {}
  return false;
}

/**
 * Resolve a named strategy by trying:
 *   1. Platform-specific library
 *   2. Generic library
 * Returns { handle, selector, source } or null.
 */
async function resolveStrategy(page, strategyName, ctx) {
  const platformList = ctx.library?.[strategyName];
  let hit = await tryStrategy(page, platformList);
  if (hit) return { ...hit, source: "platform" };

  const genericList = GENERIC_LIBRARY?.[strategyName];
  hit = await tryStrategy(page, genericList);
  if (hit) return { ...hit, source: "generic" };

  return null;
}

async function aiResolveAction(page, stepDescription, action) {
  const dom = await page.evaluate(() => {
    // Compact snapshot: visible buttons + key inputs only
    const grab = (q) =>
      Array.from(document.querySelectorAll(q))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .slice(0, 25)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          text: (el.textContent || el.value || "").trim().slice(0, 80),
          id: el.id || "",
          name: el.getAttribute("name") || "",
          href: el.getAttribute("href") || "",
          type: el.getAttribute("type") || "",
          ariaLabel: el.getAttribute("aria-label") || "",
        }));
    return {
      url: window.location.href,
      title: document.title,
      buttons: grab("button, [role='button'], input[type='submit'], input[type='button']"),
      links: grab("a[href]").slice(0, 20),
      inputs: grab("input:not([type='hidden']), select, textarea"),
    };
  });

  const elementHint =
    action === "fill"
      ? "MUST resolve to an actual <input>, <textarea>, or [contenteditable] element — NOT a <form>, <div>, or wrapper."
      : action === "click"
      ? "MUST resolve to a clickable element (button, a, [role='button'], input[type='submit'])."
      : "";

  const prompt = `You are helping execute a web testing workflow. The current page snapshot is below.
Your task is to choose the single best CSS selector for the next action.

GOAL: ${stepDescription}
ACTION TYPE: ${action}
${elementHint}

PAGE SNAPSHOT:
${JSON.stringify(dom, null, 2)}

Pick a stable CSS selector that uniquely identifies the right element. Prefer id, then name, then text-based selectors like \`button:has-text("...")\`.

Respond with ONLY this JSON:
{ "selector": "...", "reason": "..." }`;

  try {
    const resp = await callGemini(prompt, null);
    const m = resp.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : null;
    return parsed?.selector || null;
  } catch (err) {
    console.error(`[Template] AI fallback failed:`, err?.message);
    return null;
  }
}

/**
 * Recursive assertion evaluator. Supports:
 *   urlContains:    full URL (incl. query) contains substring (case-insensitive)
 *   urlNotContains: URL does NOT contain substring
 *   textContains:   page innerText contains substring (case-insensitive)
 *   anyOf:          array of conditions; passes if ANY one passes
 *   allOf:          array of conditions; passes only if ALL pass
 */
async function evaluateAssert(page, expect) {
  if (!expect || typeof expect !== "object") return { ok: true };

  if (Array.isArray(expect.anyOf)) {
    const failures = [];
    for (const cond of expect.anyOf) {
      const r = await evaluateAssert(page, cond);
      if (r.ok) return { ok: true, matched: cond };
      failures.push(r.reason);
    }
    return { ok: false, reason: `None of ${expect.anyOf.length} conditions matched (${failures.join("; ")})` };
  }

  if (Array.isArray(expect.allOf)) {
    for (const cond of expect.allOf) {
      const r = await evaluateAssert(page, cond);
      if (!r.ok) return r;
    }
    return { ok: true };
  }

  const rawUrl = page.url();
  const url = rawUrl.toLowerCase();

  // Special case: chrome-error means the browser hit an unrecoverable navigation
  // failure (WAF blocked, bad redirect, network error). Report it specifically
  // so users can distinguish "site blocked us" from "wrong selectors".
  if (url.startsWith("chrome-error://")) {
    return {
      ok: false,
      reason:
        "Browser hit a navigation error page after the previous step — the site likely blocked the request (WAF / anti-bot) or returned an invalid redirect.",
    };
  }

  if (expect.urlContains) {
    const needle = String(expect.urlContains).toLowerCase();
    if (!url.includes(needle)) {
      return { ok: false, reason: `URL "${rawUrl}" missing "${expect.urlContains}"` };
    }
  }
  if (expect.urlNotContains) {
    const needle = String(expect.urlNotContains).toLowerCase();
    if (url.includes(needle)) {
      return { ok: false, reason: `URL still contains "${expect.urlNotContains}"` };
    }
  }
  if (expect.textContains) {
    // Collect text from body PLUS dedicated alert/toast/notification elements.
    // Many sites show success messages in transient toasts that may not appear
    // in plain innerText if they're rendered into a separate fixed-position
    // container or stripped from accessible text by ARIA attributes.
    const text = (await page.evaluate(() => {
      const body = document.body?.innerText || "";
      const alerts = Array.from(
        document.querySelectorAll(
          '[class*="alert" i], [class*="toast" i], [class*="notification" i], [class*="success" i], [role="alert"], [role="status"]'
        )
      )
        .map((el) => el.textContent || "")
        .join(" ");
      return `${body} ${alerts}`;
    })).toLowerCase();
    const needle = String(expect.textContains).toLowerCase();
    if (!text.includes(needle)) {
      return { ok: false, reason: `Page text missing "${expect.textContains}"` };
    }
  }
  return { ok: true };
}

async function runStep(page, step, ctx) {
  const result = {
    id: step.id,
    type: step.type,
    status: "pending",
    selectorUsed: null,
    error: null,
    aiAssisted: false,
  };

  try {
    switch (step.type) {
      case "navigate": {
        const url = resolveNavigation(step.to, ctx.profile, ctx.baseUrl);
        if (!url) {
          result.status = "fail";
          result.error = `Could not resolve navigation target: ${JSON.stringify(step.to)}`;
          break;
        }
        // Resilient navigation: if the goto times out but we got a partial
        // page (URL changed, DOM has body), accept it. Many real sites have
        // analytics/3rd-party scripts that block "load" or "networkidle"
        // forever — the page is usable long before they finish.
        let navigated = false;
        let navError = null;
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
          navigated = true;
        } catch (err) {
          navError = err?.message || String(err);
          // Check if we still landed on something usable
          try {
            const cur = page.url();
            const hasBody = await page.evaluate(() => !!document.body && document.body.children.length > 0).catch(() => false);
            if (cur && hasBody && cur.startsWith("http")) {
              navigated = true;
              console.log(`[Template]   navigation timed out but page reached: ${cur}`);
            }
          } catch {}
        }
        if (!navigated) {
          result.status = "fail";
          result.error = `Navigation failed: ${navError}`;
          break;
        }
        try { await page.waitForLoadState("networkidle", { timeout: 4000 }); } catch {}
        await dismissBlockingOverlays(page);
        result.status = "pass";
        result.urlReached = page.url();
        break;
      }

      case "click": {
        let hit = null;

        // Path 1: AI-generated / user-defined steps carry a direct CSS selector.
        if (step.selector) {
          hit = await tryStrategy(page, [step.selector]);
          if (hit) hit.source = "direct";
        }

        // Path 2: Templated steps reference a named strategy → look up in the
        // platform + generic selector libraries.
        if (!hit && step.strategy) {
          hit = await resolveStrategy(page, step.strategy, ctx);
        }

        // Recovery: if nothing visible matched, the target may be hidden inside
        // a collapsed sidebar / hamburger menu. Click common menu openers and
        // retry once before falling back to AI.
        if (!hit) {
          const revealed = await tryRevealHiddenMenus(page);
          if (revealed) {
            if (step.selector) {
              hit = await tryStrategy(page, [step.selector]);
              if (hit) hit.source = "direct-after-reveal";
            }
            if (!hit && step.strategy) {
              hit = await resolveStrategy(page, step.strategy, ctx);
              if (hit) hit.source = hit.source ? `${hit.source}-after-reveal` : "after-reveal";
            }
          }
        }

        // AI fallback ONLY for required steps. Optional steps (e.g. variant
        // pickers on products that don't have one) should skip silently rather
        // than burn an AI call on a random element.
        const strategyLabel = step.strategy || step.selector || "click target";
        if (!hit && !step.optional && ctx.aiBudget > 0) {
          ctx.aiBudget--;
          const aiSel = await aiResolveAction(
            page,
            step.description || `Click the element for "${strategyLabel}"`,
            "click"
          );
          if (aiSel) {
            const tried = await tryStrategy(page, [aiSel]);
            if (tried) {
              hit = { ...tried, source: "ai" };
              result.aiAssisted = true;
            } else {
              console.log(`[Template]   AI suggested "${aiSel}" but it didn't match the page`);
            }
          }
        }

        if (!hit) {
          if (step.optional) {
            result.status = "skipped";
            result.error = `Optional target not found (${strategyLabel})`;
            break;
          }
          result.status = "fail";
          result.error = `No selector matched for "${strategyLabel}"`;
          break;
        }

        // Resilient click: prefer selector-based click so Playwright re-resolves
        // each attempt. Element handles go stale if the page starts navigating
        // (link preload, redirect) between resolve and click.
        const clickSel = hit.selector;
        let clicked = false;
        let clickErr = null;
        for (const opts of [{ timeout: 5000 }, { force: true, timeout: 5000 }]) {
          try {
            await page.click(clickSel, opts);
            clicked = true;
            break;
          } catch (err) {
            clickErr = err;
            // If context died (navigation started), give the new page a moment
            // and let the next iteration retry. Otherwise keep trying.
            try { await page.waitForTimeout(400); } catch {}
          }
        }
        if (!clicked) {
          // Last resort: try via handle (handle may have a fresh reference
          // because resolveStrategy queried the page, and the page may have
          // settled now).
          try {
            await hit.handle.click({ force: true, timeout: 3000 });
            clicked = true;
          } catch (err) {
            clickErr = err;
          }
        }
        if (!clicked) {
          result.status = "error";
          result.error = clickErr?.message || "click failed";
          break;
        }
        result.status = "pass";
        result.selectorUsed = hit.selector;
        result.selectorSource = hit.source;
        break;
      }

      case "fillStrategy": {
        let hit = await resolveStrategy(page, step.strategy, ctx);
        if (!hit && ctx.aiBudget > 0) {
          ctx.aiBudget--;
          const aiSel = await aiResolveAction(page, `Find the input for strategy "${step.strategy}"`, "fill");
          if (aiSel) {
            const tried = await tryStrategy(page, [aiSel]);
            if (tried) {
              hit = { ...tried, source: "ai" };
              result.aiAssisted = true;
            }
          }
        }
        if (!hit) {
          result.status = step.optional ? "skipped" : "fail";
          result.error = `No selector matched for fill strategy "${step.strategy}"`;
          break;
        }
        await hit.handle.fill(step.value || "");
        result.status = "pass";
        result.selectorUsed = hit.selector;
        result.selectorSource = hit.source;
        break;
      }

      case "keypressStrategy": {
        const hit = await resolveStrategy(page, step.strategy, ctx);
        if (hit) {
          await hit.handle.focus();
        }
        await page.keyboard.press(step.key || "Enter");
        result.status = "pass";
        result.selectorUsed = hit?.selector || null;
        break;
      }

      case "fill": {
        const sel = step.selector;
        const handle = await page.$(sel);
        if (!handle) {
          result.status = step.optional ? "skipped" : "fail";
          result.error = `Fill target not found: ${sel}`;
          break;
        }
        await handle.fill(step.value || "");
        result.status = "pass";
        result.selectorUsed = sel;
        break;
      }

      case "keypress": {
        const sel = step.selector;
        const handle = await page.$(sel);
        if (handle) {
          await handle.focus();
          await page.keyboard.press(step.key || "Enter");
        } else {
          await page.keyboard.press(step.key || "Enter");
        }
        result.status = "pass";
        result.selectorUsed = sel;
        break;
      }

      case "assert": {
        // Tight polling loop — 30 attempts × 200ms = 6 seconds total.
        // Aggressive polling catches transient success banners that some sites
        // show for as little as 1-2 seconds before fading out. The wider window
        // also tolerates slow AJAX responses without being slow on the happy path.
        const maxAttempts = 30;
        const pollIntervalMs = 200;
        let evalResult = { ok: false, reason: "no attempts" };
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          evalResult = await evaluateAssert(page, step.expect || {});
          if (evalResult.ok) break;
          if (attempt < maxAttempts - 1) {
            await page.waitForTimeout(pollIntervalMs);
          }
        }
        if (!evalResult.ok) {
          // Diagnostic: dump a short sample of the actual page text so we
          // can see WHY the assertion didn't match (form didn't submit?
          // banner in an iframe? site uses a toast that disappears?).
          try {
            const sample = (await page.evaluate(() => document.body?.innerText || ""))
              .replace(/\s+/g, " ")
              .slice(0, 500);
            console.log(`[Template]   assert-fail page-text-sample: "${sample}"`);
            console.log(`[Template]   assert-fail page-url: ${page.url()}`);
          } catch {}
          result.status = "fail";
          result.error = evalResult.reason || "assertion failed";
          break;
        }
        result.status = "pass";
        result.matched = evalResult.matched;
        break;
      }

      case "wait": {
        await page.waitForTimeout(step.duration || 1000);
        result.status = "pass";
        break;
      }

      default:
        result.status = "fail";
        result.error = `Unknown step type: ${step.type}`;
    }

    if (step.waitAfter && result.status !== "fail") {
      await page.waitForTimeout(step.waitAfter);
    }
  } catch (err) {
    result.status = "error";
    result.error = err?.message || String(err);
  }

  return result;
}

export async function executeTemplate(template, profile, baseUrl) {
  console.log(`[Template] Executing "${template.name}" on ${baseUrl}`);
  const library = selectorLibraryFor(template.platform);
  const ctx = {
    profile,
    baseUrl,
    library,
    aiBudget: MAX_AI_FALLBACKS,
  };

  let browser = null;
  const stepResults = [];
  let overallStatus = "pass";
  let failedAt = null;

  try {
    browser = await launchBrowser({ headless: true });
    const browserCtx = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });
    const page = await browserCtx.newPage();
    page.setDefaultTimeout(20000);
    attachDialogHandler(page, "Template");

    for (const step of template.steps) {
      const r = await runStep(page, step, ctx);
      stepResults.push(r);
      console.log(
        `[Template]   ${step.id}: ${r.status}${r.aiAssisted ? " [ai]" : ""}${r.error ? ` — ${r.error}` : ""}`
      );
      if (r.status === "fail" || r.status === "error") {
        overallStatus = r.status;
        failedAt = step.id;
        break;
      }
    }
  } catch (err) {
    overallStatus = "error";
    console.error(`[Template] Run failed:`, err?.message);
  } finally {
    if (browser) try { await browser.close(); } catch {}
  }

  return {
    templateId: template.id || template.name,
    name: template.name,
    platform: template.platform,
    goal: template.goal,
    pageUrl: baseUrl,
    status: overallStatus, // 'pass' | 'fail' | 'error'
    failedAt,
    steps: stepResults,
    aiFallbacksUsed: MAX_AI_FALLBACKS - ctx.aiBudget,
  };
}
