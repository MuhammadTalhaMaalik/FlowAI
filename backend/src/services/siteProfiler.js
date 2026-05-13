import { launchBrowser } from "../browser.js";
import { callGemini } from "./aiGemini.js";
import { getDb } from "../db.js";

/**
 * Site Profiling
 *
 * Step 1 of the new workflow generation pipeline. Given a crawled site:
 *   - Detect the e-commerce platform via DOM/HTML heuristics (no AI).
 *   - Classify every crawled page by its primary role (Gemini Flash, one batched call).
 *   - Persist the resulting profile to Supabase, one row per site.
 *
 * Later stages (templates + execution) read the profile to know "where is the
 * product listing", "where is the cart", "is this Shopify", etc.
 */

const ROLE_VALUES = new Set([
  "home", "category", "product", "cart", "checkout",
  "account", "contact", "info", "search", "blog", "other",
]);

/* -------------------------- platform detection -------------------------- */

export async function detectPlatform(url) {
  let browser = null;
  try {
    browser = await launchBrowser({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    try {
      await page.waitForLoadState("networkidle", { timeout: 8000 });
    } catch {}

    const signals = await page.evaluate(() => {
      const html = document.documentElement.outerHTML.toLowerCase();
      const meta = (n) =>
        (document.querySelector(`meta[name="${n}"]`)?.content || "").toLowerCase();
      const bodyClasses = (document.body?.className || "").toLowerCase();

      // Shopify
      const shopify = {
        windowShopify: typeof window.Shopify !== "undefined",
        themeObject: !!window.Shopify && !!window.Shopify.theme,
        cdnRef: html.includes("cdn.shopify.com") || html.includes("cdn.shopifycdn.net"),
        generatorMeta: meta("generator").includes("shopify"),
        productsUrlPattern: html.includes("/products/"),
        collectionsUrlPattern: html.includes("/collections/"),
        myShopifyDomain: html.includes(".myshopify.com"),
      };

      // WooCommerce
      const woo = {
        bodyClass:
          bodyClasses.includes("woocommerce") ||
          bodyClasses.includes("woocommerce-page"),
        generatorMeta: meta("generator").includes("woocommerce"),
        cssClasses: html.includes("wc-block") || html.includes("woocommerce-"),
        ajaxUrl: html.includes("wc-ajax="),
      };

      // Magento
      const magento = {
        mageInit: html.includes("mage-init") || html.includes("data-mage-init"),
        magentoStatic: html.includes("/static/version") && html.includes("/frontend/"),
        generatorMeta: meta("generator").includes("magento"),
      };

      // BigCommerce
      const bigcommerce = {
        cdnRef: html.includes("cdn11.bigcommerce.com"),
        generatorMeta: meta("generator").includes("bigcommerce"),
      };

      // Generic React / Next.js (not an e-com platform per se, but signal)
      const react = {
        nextData: !!document.getElementById("__NEXT_DATA__"),
        reactRoot: !!document.getElementById("__next") || !!document.getElementById("root"),
        viteRef: html.includes('id="vite-') || html.includes("/_vite/"),
      };

      return { shopify, woo, magento, bigcommerce, react };
    });

    await ctx.close();

    const score = (o) => Object.values(o).filter(Boolean).length;
    const scores = {
      shopify: score(signals.shopify),
      woocommerce: score(signals.woo),
      magento: score(signals.magento),
      bigcommerce: score(signals.bigcommerce),
      generic_react: score(signals.react),
    };

    // Pick the platform with the strongest score, but require at least 2 hits
    // to claim a real platform (anything < 2 means "generic" or "unknown").
    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [topName, topScore] = ranked[0];

    let platform = "generic";
    if (topScore >= 2 && topName !== "generic_react") platform = topName;
    else if (topScore >= 2 && topName === "generic_react") platform = "generic_react";
    else if (topScore === 0) platform = "unknown";

    return { platform, score: topScore, signals, scores };
  } finally {
    if (browser) try { await browser.close(); } catch {}
  }
}

/* -------------------------- page role classification -------------------------- */

function compactPage(p) {
  return {
    url: p.url,
    title: (p.title || "").slice(0, 80),
    forms: p.forms || 0,
    inputs: p.inputs || 0,
    buttons: p.buttons || 0,
    linkCount: (p.links || []).length,
    hasForm: !!p.hasForm,
  };
}

export async function classifyPages(crawlResults) {
  const pages = (crawlResults || []).map(compactPage);
  if (pages.length === 0) return [];

  const prompt = `You are classifying pages of an e-commerce website to determine each page's primary purpose.

ROLE CHOICES (pick exactly one per page):
- "home"     — the main landing page; hero/featured content
- "category" — product listing / collection / category page (multiple products)
- "product"  — single product detail page (one product, add-to-cart present)
- "cart"     — shopping cart / basket page
- "checkout" — checkout form (address, shipping, payment)
- "account"  — login / signup / register / account dashboard
- "contact"  — contact / get-in-touch form
- "info"     — about / terms / privacy / policy / FAQ / shipping-info
- "search"   — search results page
- "blog"     — article or blog listing
- "other"    — none of the above

Use the URL path as a strong hint:
  /, /home                                → home
  /collections/*, /categories/*, /shop    → category
  /products/*, /product/*, /p/*           → product
  /cart, /basket, /bag                    → cart
  /checkout, /pay, /order                 → checkout
  /account, /login, /register, /signin    → account
  /contact, /contact-us                   → contact
  /about, /terms, /privacy, /policy, /faq → info
  /search, ?q=                            → search
  /blog, /news, /articles                 → blog

PAGES TO CLASSIFY (${pages.length}):
${JSON.stringify(pages, null, 2)}

Respond with ONLY this JSON (no markdown, no commentary):
{
  "classifications": [
    { "url": "...", "role": "...", "confidence": 0-100 }
  ]
}`;

  const response = await callGemini(prompt, null);

  // Robust parse
  let parsed = null;
  try {
    parsed = JSON.parse(response);
  } catch {
    const m = response.match(/\{[\s\S]*\}/);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch {}
    }
  }
  const out = (parsed?.classifications || []).filter(
    (c) => c && typeof c.url === "string" && ROLE_VALUES.has(c.role)
  );
  return out;
}

/* -------------------------- aggregate + persist -------------------------- */

function pickBestByRole(classifications) {
  const byRole = {};
  for (const c of classifications) {
    const cur = byRole[c.role];
    if (!cur || (c.confidence || 0) > (cur.confidence || 0)) {
      byRole[c.role] = { url: c.url, confidence: c.confidence || 0 };
    }
  }
  return byRole;
}

export async function buildSiteProfile(siteId, baseUrl, crawlResults) {
  console.log(`[Profile] Building profile for site ${siteId} (${baseUrl})`);

  // 1. Platform detection (deterministic, ~3s)
  const platformResult = await detectPlatform(baseUrl);
  console.log(`[Profile]   platform=${platformResult.platform} score=${platformResult.score}`);

  // 2. Page role classification (1 Gemini call, batched)
  const classifications = await classifyPages(crawlResults).catch((err) => {
    console.error(`[Profile]   classification failed:`, err?.message);
    return [];
  });
  console.log(`[Profile]   classified ${classifications.length} pages`);

  const pagesByRole = pickBestByRole(classifications);
  console.log(`[Profile]   roles found: ${Object.keys(pagesByRole).join(", ") || "(none)"}`);

  // 3. Upsert
  const db = getDb();
  const payload = {
    site_id: siteId,
    platform: platformResult.platform,
    platform_score: platformResult.score,
    platform_signals: platformResult.signals,
    classifications,
    pages_by_role: pagesByRole,
    selectors: {}, // populated by templates as they learn
    generated_at: new Date().toISOString(),
  };

  const { data: existing } = await db
    .from("site_profiles")
    .select("id, selectors")
    .eq("site_id", siteId)
    .maybeSingle();

  // Preserve learned selectors across re-profiles
  if (existing?.selectors) payload.selectors = existing.selectors;

  const { data, error } = await db
    .from("site_profiles")
    .upsert(payload, { onConflict: "site_id" })
    .select();
  if (error) throw error;
  return data?.[0] || payload;
}

export async function getSiteProfile(siteId) {
  const db = getDb();
  const { data, error } = await db
    .from("site_profiles")
    .select("*")
    .eq("site_id", siteId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}
