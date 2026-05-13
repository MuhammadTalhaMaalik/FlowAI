import { launchBrowser } from "../browser.js";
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

function urlFor(role, profile, baseUrl) {
  const entry = profile?.pages_by_role?.[role];
  if (entry?.url) return entry.url;
  return null;
}

function resolveNavigation(stepTo, profile, baseUrl) {
  if (!stepTo) return null;
  // role lookup
  if (stepTo.role) {
    const u = urlFor(stepTo.role, profile, baseUrl);
    if (u) return u;
  }
  // fallback role
  if (stepTo.fallback?.role) {
    const u = urlFor(stepTo.fallback.role, profile, baseUrl);
    if (u) return u;
  }
  // raw urlPath against base
  if (stepTo.urlPath) {
    try {
      return new URL(stepTo.urlPath, baseUrl).toString();
    } catch {
      return null;
    }
  }
  return baseUrl;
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
        let hit = await resolveStrategy(page, step.strategy, ctx);

        // AI fallback ONLY for required steps. Optional steps (e.g. variant
        // pickers on products that don't have one) should skip silently rather
        // than burn an AI call on a random element.
        if (!hit && !step.optional && ctx.aiBudget > 0) {
          ctx.aiBudget--;
          const aiSel = await aiResolveAction(page, `Click the element for strategy "${step.strategy}"`, "click");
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
            result.error = `Optional target not found (${step.strategy})`;
            break;
          }
          result.status = "fail";
          result.error = `No selector matched for strategy "${step.strategy}"`;
          break;
        }

        try {
          await hit.handle.scrollIntoViewIfNeeded({ timeout: 2000 });
        } catch {}
        try {
          await hit.handle.click({ timeout: 5000 });
        } catch {
          await hit.handle.click({ force: true });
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
        const { urlContains, textContains } = step.expect || {};
        const url = page.url();
        if (urlContains && !url.includes(urlContains)) {
          result.status = "fail";
          result.error = `Expected URL to contain "${urlContains}" but got ${url}`;
          break;
        }
        if (textContains) {
          const text = await page.evaluate(() => document.body?.innerText || "");
          if (!text.toLowerCase().includes(textContains.toLowerCase())) {
            result.status = "fail";
            result.error = `Expected page text to contain "${textContains}"`;
            break;
          }
        }
        result.status = "pass";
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
