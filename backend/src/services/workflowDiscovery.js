import { templatesForProfile } from "./workflowTemplates.js";
import { getSiteProfile } from "./siteProfiler.js";
import { callGemini } from "./aiGemini.js";
import { loadSiteCredentials, applyCredentialsToSteps } from "./credentialHelper.js";

/**
 * Unified workflow discovery for a site.
 *
 *   templates  → workflows that apply to the detected platform (Shopify, Woo, generic)
 *                — have steps inline, run immediately
 *   AI-found   → workflows that templates don't cover (auth, password reset, etc.)
 *                — no steps yet; steps generated on demand at Run time
 *
 * Returns a single deduplicated list keyed by goal type.
 */

const TEMPLATE_GOAL_BLOCKLIST = new Set(); // future use if we want to suppress templates

function buildWorkflowFromTemplate(t, baseUrl, profile) {
  // Resolve the template's first navigate step to a real start URL where possible
  const firstNav = (t.steps || []).find((s) => s.type === "navigate");
  let startUrl = baseUrl;
  if (firstNav?.to?.role) {
    const role = firstNav.to.role;
    const entry = profile?.pages_by_role?.[role];
    if (entry?.url) startUrl = entry.url;
  } else if (firstNav?.to?.urlPath) {
    try { startUrl = new URL(firstNav.to.urlPath, baseUrl).toString(); } catch {}
  }
  return {
    id: `template:${t.id}`,
    type: t.goal || "unknown",
    name: t.name,
    description: t.description,
    source: "template",
    platform: t.platform,
    startUrl,
    steps: t.steps,
    stepCount: (t.steps || []).length,
    confidence: 95,
  };
}

async function aiDiscoverWorkflows(profile, baseUrl) {
  const roles = profile?.pages_by_role || {};
  const roleList = Object.entries(roles).map(([role, info]) => ({
    role,
    url: info?.url || null,
    confidence: info?.confidence || 0,
  }));
  if (roleList.length === 0) return [];

  const prompt = `You are analyzing a website to list user workflows that can be tested. FIRST identify the site's *category*, then suggest workflows appropriate for THAT category. DO NOT suggest e-commerce workflows on non-commercial sites.

SITE BASE URL: ${baseUrl}
PLATFORM: ${profile?.platform || "unknown"}
DETECTED PAGES BY ROLE (from crawl):
${JSON.stringify(roleList, null, 2)}

STEP 1 — Pick the most likely category:
  "ecommerce"     — has product/cart/checkout roles (storefronts, shops)
  "content"       — articles, encyclopedias, blogs, news, documentation (Wikipedia, BBC, dev.to)
  "saas"          — dashboards, app workspaces (Notion, GitHub, Linear)
  "forum"         — Q&A, comments, voting (Stack Overflow, Reddit)
  "service"       — listings + search/filter (job boards, real-estate, restaurants, hotels)
  "social"        — profiles, posts (Twitter, Facebook)
  "media"         — videos, streaming (YouTube)
  "informational" — corporate/marketing/landing pages

STEP 2 — Suggest workflows ONLY appropriate for that category. Strict rules:

  IF category is "ecommerce":  suggest from {login, signup, password_reset, search, browse_catalog, view_cart, checkout, add_to_wishlist, contact, newsletter, view_account}
  IF category is "content":    suggest from {search, browse_article, view_categories, login, signup, donate, share_article}.   DO NOT suggest checkout/cart/newsletter unless the crawl explicitly shows those exist.
  IF category is "saas":       suggest from {login, signup, password_reset, view_dashboard, create_resource, search, view_account, contact}
  IF category is "forum":      suggest from {search, view_question, view_top_posts, login, signup, browse_tag}
  IF category is "service":    suggest from {search, filter_results, view_listing_detail, login, signup, contact, save_to_favorites}
  IF category is "social":     suggest from {login, signup, search, view_profile}
  IF category is "media":      suggest from {search, view_content, login, signup, browse_categories}
  IF category is "informational": suggest from {contact, search, browse, login}

CRITICAL: only suggest a workflow if there's clear evidence in the detected pages OR strong convention for that category. DO NOT hallucinate workflows that don't exist on the site. If unsure, omit it.

For workflows you suggest, "startUrl" must be a real URL — prefer ones from DETECTED PAGES BY ROLE; otherwise compose using common conventions for the category:
  login         → /login   /signin   /account/login
  signup        → /signup  /register /account/create
  password_reset → /password-reset /forgot-password
  contact       → /contact /contact-us
  search        → use the home page; the workflow itself will submit a query

RESPOND with ONLY this JSON (no markdown):
{
  "category": "content" | "ecommerce" | "saas" | "forum" | "service" | "social" | "media" | "informational",
  "categoryReason": "one sentence why",
  "workflows": [
    {
      "type": "search",
      "name": "Search the site",
      "description": "Submit a query and view results",
      "startUrl": "...",
      "confidence": 0-100
    }
  ]
}`;

  try {
    const resp = await callGemini(prompt, null);
    let parsed = null;
    try { parsed = JSON.parse(resp); }
    catch {
      const m = resp.match(/\{[\s\S]*\}/);
      if (m) { try { parsed = JSON.parse(m[0]); } catch {} }
    }
    const category = parsed?.category;
    const list = parsed?.workflows || [];
    if (category) {
      console.log(`[Discovery] site category=${category}: ${parsed.categoryReason || ""}`);
    }
    return list
      .filter((w) => w && typeof w.type === "string" && typeof w.name === "string")
      .map((w) => ({
        id: `ai:${w.type}`,
        type: w.type,
        name: w.name,
        description: w.description || "",
        source: "ai",
        platform: null,
        siteCategory: category || null,
        startUrl: w.startUrl || baseUrl,
        steps: [],          // generated lazily at Run time
        stepCount: null,
        confidence: w.confidence ?? 70,
        // Goal text for the generator when steps are needed
        goal: `${w.name}. ${w.description || ""}`.trim(),
      }));
  } catch (err) {
    console.error("[Discovery] AI workflow discovery failed:", err?.message);
    return [];
  }
}

export async function discoverAllWorkflows(siteId, baseUrl) {
  const profile = await getSiteProfile(siteId);
  const siteCreds = await loadSiteCredentials(siteId);

  // 1. Templates — credentials-aware: login flows when creds exist, signup flows otherwise.
  //    Apply credentials to template steps NOW (before preview) so the preview the
  //    user sees matches exactly what will execute.
  const templates = templatesForProfile(profile, siteCreds).map((t) => {
    const withCreds = { ...t, steps: applyCredentialsToSteps(t.steps, siteCreds) };
    return buildWorkflowFromTemplate(withCreds, baseUrl, profile);
  });

  // 2. AI-discovered (skipping types that templates already cover)
  const templateTypes = new Set(templates.map((t) => t.type));
  const ai = (await aiDiscoverWorkflows(profile, baseUrl))
    .filter((w) => !templateTypes.has(w.type) && !TEMPLATE_GOAL_BLOCKLIST.has(w.type))
    .slice(0, 5); // cap to protect Gemini free-tier quota (20 req/day on Flash)

  // 3. Merge
  return [...templates, ...ai];
}
