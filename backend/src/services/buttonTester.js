import { launchBrowser, attachDialogHandler } from "../browser.js";
import { dismissBlockingOverlays } from "./formTester.js";

/**
 * Standalone button tester.
 *
 * Finds visible clickable elements that are NOT inside a <form>, clicks each in
 * isolation, and detects whether it did *anything* — URL change, hash change,
 * title change, scroll, DOM mutations, or a new tab/popup. Any of those = pass.
 *
 * Pre-handles "side-effect" links (mailto:, tel:, javascript:) as automatic
 * passes since they delegate to the OS/external apps and won't show DOM changes.
 *
 * Returns: [{ url, label, selector, status, beforeUrl, afterUrl, dirty, reason, error? }, ...]
 */

const DESTRUCTIVE_TEXT = /(delete|remove|trash|destroy|cancel|logout|sign\s*out|unsubscribe|opt\s*out|close\s*account|deactivate)/i;
const NAV_TEXT = /^(home|menu|nav)$/i;
const MAX_BUTTONS_PER_PAGE = 4;
const CLICK_TIMEOUT_MS = 4000;
const SETTLE_MS = 700;

async function extractCandidateButtons(page) {
  return page.evaluate(
    ({ destrSrc, navSrc, max }) => {
      const destructiveRegex = new RegExp(destrSrc, "i");
      const navRegex = new RegExp(navSrc, "i");

      const candidates = Array.from(
        document.querySelectorAll(
          "button, [role='button'], input[type='button'], a.btn, a.button, a[class*='btn-'], a[class*='button'], a[href^='mailto:'], a[href^='tel:']"
        )
      );

      const seen = new Set();
      const out = [];

      for (const el of candidates) {
        if (out.length >= max) break;
        if (el.closest("form")) continue;

        const rect = el.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 20) continue;

        const text = (el.textContent || el.value || "").trim().replace(/\s+/g, " ");
        const aria = el.getAttribute("aria-label") || "";
        const label = text || aria;
        if (!label || label.length > 80) continue;

        if (destructiveRegex.test(label)) continue;
        if (navRegex.test(label)) continue;

        const tag = el.tagName.toLowerCase();
        const href = tag === "a" ? el.getAttribute("href") || "" : "";

        let selector = null;
        if (el.id) {
          selector = `#${CSS.escape(el.id)}`;
        } else if (tag === "button") {
          selector = `button:has-text(${JSON.stringify(label.slice(0, 40))})`;
        } else if (tag === "a") {
          selector = href
            ? `a[href=${JSON.stringify(href)}]`
            : `a:has-text(${JSON.stringify(label.slice(0, 40))})`;
        } else {
          selector = `[role='button']:has-text(${JSON.stringify(label.slice(0, 40))})`;
        }

        const key = `${label.toLowerCase()}|${selector}`;
        if (seen.has(key)) continue;
        seen.add(key);

        out.push({ label, selector, tag, href });
      }

      return out;
    },
    {
      destrSrc: DESTRUCTIVE_TEXT.source,
      navSrc: NAV_TEXT.source,
      max: MAX_BUTTONS_PER_PAGE,
    }
  );
}

async function captureState(page) {
  try {
    return await page.evaluate(() => ({
      url: window.location.href,
      title: document.title,
      bodyHead: (document.body?.innerText || "").slice(0, 800),
      scrollY: Math.round(window.scrollY),
    }));
  } catch {
    return { url: "", title: "", bodyHead: "", scrollY: 0 };
  }
}

// Wire up a MutationObserver inside the page; returns a mutation counter readback
async function installMutationCounter(page) {
  await page.evaluate(() => {
    window.__flowaiMut = 0;
    if (window.__flowaiObs) {
      try { window.__flowaiObs.disconnect(); } catch {}
    }
    window.__flowaiObs = new MutationObserver((muts) => {
      window.__flowaiMut += muts.length;
    });
    window.__flowaiObs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  });
}

async function readMutationCounter(page) {
  try {
    return await page.evaluate(() => window.__flowaiMut || 0);
  } catch {
    return 0;
  }
}

function classifyHref(href) {
  if (!href) return null;
  const h = href.trim().toLowerCase();
  if (h.startsWith("mailto:")) return "mailto";
  if (h.startsWith("tel:")) return "tel";
  if (h.startsWith("sms:")) return "sms";
  if (h.startsWith("javascript:")) return "javascript";
  if (h.startsWith("#")) return "anchor";
  return null;
}

async function testButtonsOnPage(browser, url) {
  const results = [];
  let page = null;
  let context = null;
  try {
    context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });
    page = await context.newPage();
    attachDialogHandler(page, "Button");
    page.setDefaultTimeout(20000);

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    try {
      await page.waitForLoadState("networkidle", { timeout: 4000 });
    } catch {}
    // Dismiss overlays ONCE per page, not per button.
    await dismissBlockingOverlays(page);

    const buttons = await extractCandidateButtons(page);
    console.log(`[FlowAI] (buttons) ${url}: ${buttons.length} candidates`);

    for (const btn of buttons) {
      const result = {
        url,
        label: btn.label,
        selector: btn.selector,
        tag: btn.tag,
        href: btn.href || null,
        status: "pending",
        beforeUrl: "",
        afterUrl: "",
        dirty: false,
        reason: null,
        error: null,
      };

      // Auto-pass side-effect links (mailto/tel/sms): they delegate to OS, page won't change
      const hrefKind = classifyHref(btn.href);
      if (hrefKind === "mailto" || hrefKind === "tel" || hrefKind === "sms") {
        result.status = "pass";
        result.dirty = true;
        result.beforeUrl = url;
        result.afterUrl = btn.href;
        result.reason = `External handler (${hrefKind})`;
        results.push(result);
        continue;
      }

      // Re-baseline ONLY if we drifted from baseline (most clicks don't navigate).
      // Saves ~15s per button on Shopify-grade sites.
      if (page.url() !== url) {
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
          await page.waitForTimeout(300);
        } catch {}
      }

      await installMutationCounter(page);
      const before = await captureState(page);
      result.beforeUrl = before.url;

      // Detect popup (new tab) opens
      const popupPromise = context
        .waitForEvent("page", { timeout: 1200 })
        .catch(() => null);

      try {
        const handle = await page.$(btn.selector);
        if (!handle) {
          result.status = "missing";
          result.error = "Element not found at selector";
          results.push(result);
          continue;
        }

        try { await handle.scrollIntoViewIfNeeded({ timeout: 2000 }); } catch {}

        try {
          await handle.click({ timeout: CLICK_TIMEOUT_MS });
        } catch {
          await handle.click({ force: true, timeout: CLICK_TIMEOUT_MS });
        }

        await page.waitForTimeout(SETTLE_MS);

        const after = await captureState(page);
        const mutations = await readMutationCounter(page);
        const popup = await popupPromise;

        result.afterUrl = after.url;

        const urlChanged = after.url !== before.url;
        const titleChanged = after.title !== before.title;
        const bodyChanged = after.bodyHead !== before.bodyHead;
        const scrolled = Math.abs(after.scrollY - before.scrollY) > 30;
        const dommed = mutations > 0;
        const popped = !!popup;

        result.dirty = urlChanged || titleChanged || bodyChanged || scrolled || dommed || popped;

        if (popup) {
          try { await popup.close(); } catch {}
        }

        if (result.dirty) {
          result.status = "pass";
          const reasons = [];
          if (urlChanged) reasons.push("url");
          if (titleChanged) reasons.push("title");
          if (bodyChanged) reasons.push("body");
          if (scrolled) reasons.push(`scroll(${after.scrollY - before.scrollY}px)`);
          if (dommed) reasons.push(`dom(${mutations})`);
          if (popped) reasons.push("popup");
          result.reason = reasons.join("+");
        } else {
          result.status = "fail";
          result.error = "Click produced no observable change";
        }
      } catch (err) {
        result.status = "error";
        result.error = err?.message || String(err);
      }

      results.push(result);
    }
  } catch (err) {
    console.error(`[FlowAI] (buttons) page error for ${url}:`, err?.message);
  } finally {
    if (page) {
      try { await page.close(); } catch {}
    }
    if (context) {
      try { await context.close(); } catch {}
    }
  }
  return results;
}

export async function testStandaloneButtons(urls = []) {
  if (!urls.length) return [];
  let browser = null;
  const all = [];
  try {
    browser = await launchBrowser({ headless: true });
    for (let i = 0; i < urls.length; i++) {
      console.log(`[FlowAI] (buttons) ${i + 1}/${urls.length}: ${urls[i]}`);
      const pageResults = await testButtonsOnPage(browser, urls[i]);
      all.push(...pageResults);
    }
  } finally {
    if (browser) {
      try { await browser.close(); } catch {}
    }
  }
  return all;
}
