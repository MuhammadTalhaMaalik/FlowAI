import "dotenv/config";
import express from "express";
import bodyParser from "body-parser";
import cors from "cors";
import path from "path";
import { crawlWebsiteIntelligent } from "./services/crawler.js";
import { detectFormsFromCrawl } from "./services/workflowDetection.js";
import { testForms, extractPageFormData, getAIFormFillPlan, dismissBlockingOverlays } from "./services/formTester.js";
import { chromium } from "playwright";
import { launchBrowser } from "./browser.js";
import { testLinks } from "./services/linkTester.js";
import { testResponsive, getScreenshots, clearScreenshots } from "./services/responsiveTester.js";
import { testPerformance } from "./services/performanceTester.js";
import { detectWorkflows, executeWorkflow, discoverWorkflows } from "./services/workflowEngine.js";
import { getDb, isDbConfigured } from "./db.js";
import { runFullSiteTest } from "./services/runOrchestrator.js";
import { listChangesForRun } from "./services/runStore.js";
import {
  buildRunReport,
  renderRunReportHtml,
  renderRunReportPdf,
  renderRunReportCsv,
} from "./services/reportBuilder.js";
import { generateCustomWorkflow } from "./services/customWorkflowGenerator.js";
import { executeTemplate } from "./services/templateExecutor.js";
import { getSiteProfile } from "./services/siteProfiler.js";
import { discoverAllWorkflows } from "./services/workflowDiscovery.js";
import {
  loadSiteCredentials,
  saveSiteCredentials,
  applyCredentialsToSteps,
  extractCredsFromSteps,
} from "./services/credentialHelper.js";

const app = express();
app.use(cors());
app.use(bodyParser.json({ limit: "5mb" }));

// Serve screenshots as static files
app.use("/screenshots", express.static(path.join(process.cwd(), "screenshots")));

// One-shot cleanup for bugs created with the legacy {kind}|{url} signature.
// Safe to call: only deletes rows whose signature is NOT in the new entity:N format.
app.post("/api/debug/cleanup-legacy-bugs", async (req, res) => {
  if (!isDbConfigured()) return res.status(503).json({ error: "db not configured" });
  try {
    const db = getDb();
    const { data: legacy } = await db
      .from("bugs")
      .select("id, signature")
      .not("signature", "like", "entity:%");
    const ids = (legacy || []).map((b) => b.id);
    if (ids.length === 0) return res.json({ deleted: 0 });
    const { error } = await db.from("bugs").delete().in("id", ids);
    if (error) throw error;
    res.json({ deleted: ids.length });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/debug/db", async (req, res) => {
  if (!isDbConfigured()) return res.status(503).json({ error: "db not configured" });
  try {
    const db = getDb();
    const tables = ["sites", "runs", "entities", "entity_results", "changes", "bugs"];
    const counts = {};
    for (const t of tables) {
      const { count, error } = await db.from(t).select("*", { count: "exact", head: true });
      counts[t] = error ? `err: ${error.message}` : count;
    }
    const { data: recentRuns } = await db
      .from("runs")
      .select("id, site_id, status, summary, started_at, finished_at")
      .order("id", { ascending: false })
      .limit(5);
    const { data: recentResults } = await db
      .from("entity_results")
      .select("id, run_id, entity_id, status, reason")
      .order("id", { ascending: false })
      .limit(20);
    const { data: recentEntities } = await db
      .from("entities")
      .select("*")
      .order("id", { ascending: false })
      .limit(20);
    res.json({ counts, recentRuns, recentResults, recentEntities });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/health", async (req, res) => {
  if (!isDbConfigured()) {
    return res.status(503).json({ ok: false, db: "not_configured" });
  }
  try {
    const { error } = await getDb().from("sites").select("id").limit(1);
    if (error) throw error;
    res.json({ ok: true, db: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, db: "error", error: err?.message });
  }
});


app.post("/api/intelligent-crawl", async (req, res) => {
  const { url, maxDepth = 3, maxPages = 50 } = req.body || {};
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Missing or invalid URL" });
  }
  try {
    const result = await crawlWebsiteIntelligent(url, Number(maxDepth), Number(maxPages));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.post("/api/detect-forms", async (req, res) => {
  const { crawlData } = req.body || {};
  if (!crawlData || !Array.isArray(crawlData?.results)) {
    return res.status(400).json({ error: "Missing crawl results" });
  }
  try {
    const detection = await detectFormsFromCrawl(crawlData);
    res.json(detection);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Get form fill plan without executing (for preview/customization)
app.post("/api/get-form-plan", async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Missing or invalid URL" });
  }
  
  let browser = null;
  let page = null;
  
  try {
    console.log(`[FlowAI] Getting form plan for: ${url}`);
    
    // Launch browser
    browser = await launchBrowser({ headless: true });
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    });
    page = await context.newPage();
    page.setDefaultTimeout(30000);
    
    // Navigate to the form page (use domcontentloaded for JS-heavy sites)
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    
    // Wait for networkidle with shorter timeout (optional, don't fail if it times out)
    try {
      await page.waitForLoadState("networkidle", { timeout: 10000 });
    } catch {
      // Continue even if networkidle times out - page may still be usable
    }
    
    // Scroll to trigger lazy loading, then wait for forms to render
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(1000);
    
    // Dismiss any blocking overlays
    await dismissBlockingOverlays(page);
    
    // Extract form data
    const formData = await extractPageFormData(page);
    
    if (!formData.forms || formData.forms.length === 0) {
      return res.status(400).json({ error: "No forms found on page" });
    }
    
    // Get AI plan for filling the form
    const aiPlan = await getAIFormFillPlan(formData);
    
    if (!aiPlan || !aiPlan.fillActions) {
      return res.status(500).json({ error: "AI could not generate form fill plan" });
    }
    
    // Return the plan with form metadata
    res.json({
      url,
      title: formData.title,
      formData: {
        inputs: formData.forms[0]?.inputs || [],
        buttons: formData.forms[0]?.buttons || [],
      },
      aiPlan: {
        fillActions: aiPlan.fillActions,
        submitSelector: aiPlan.submitSelector,
        submitDescription: aiPlan.submitDescription,
      },
    });
    
  } catch (err) {
    console.error(`[FlowAI] Error getting form plan:`, err?.message);
    res.status(500).json({ error: err?.message || String(err) });
  } finally {
    if (page) {
      try { await page.context().close(); } catch {}
    }
    if (browser) {
      try { await browser.close(); } catch {}
    }
  }
});

app.post("/api/test-forms", async (req, res) => {
  const { formPages, customPlan } = req.body || {};
  if (!Array.isArray(formPages)) {
    return res.status(400).json({ error: "Missing formPages array" });
  }
  try {
    const results = await testForms(formPages, { customPlan });
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.post("/api/test-links", async (req, res) => {
  const { crawlData, testExternal = false, maxLinks = 100 } = req.body || {};
  if (!crawlData || !Array.isArray(crawlData?.results)) {
    return res.status(400).json({ error: "Missing crawl results" });
  }
  try {
    const results = await testLinks(crawlData, { testExternal, maxLinks });
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.post("/api/test-responsive", async (req, res) => {
  const { urls } = req.body || {};
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: "Missing urls array" });
  }
  try {
    const results = await testResponsive(urls);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.get("/api/screenshots", (req, res) => {
  try {
    const screenshots = getScreenshots();
    res.json({ screenshots });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.delete("/api/screenshots", (req, res) => {
  try {
    const result = clearScreenshots();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.post("/api/test-performance", async (req, res) => {
  const { urls } = req.body || {};
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: "Missing urls array" });
  }
  try {
    const results = await testPerformance(urls);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// New intelligent workflow discovery endpoint
app.post("/api/discover-workflows", async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Missing or invalid URL" });
  }
  try {
    console.log(`[FlowAI] Discovering workflows for: ${url}`);
    const result = await discoverWorkflows({ url });
    res.json(result);
  } catch (err) {
    console.error(`[FlowAI] Workflow discovery error:`, err?.message);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Legacy detect-workflows endpoint (kept for backward compatibility)
app.post("/api/detect-workflows", async (req, res) => {
  const { url, maxSteps = 12, goal = "checkout" } = req.body || {};
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Missing or invalid URL" });
  }
  try {
    const result = await detectWorkflows({ url, maxSteps: Number(maxSteps), goal });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.post("/api/execute-workflow", async (req, res) => {
  const { url, pageUrl, steps } = req.body || {};
  console.log(`[FlowAI] Execute workflow request: ${steps?.length || 0} steps for ${pageUrl || url}`);
  
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Missing or invalid URL" });
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    console.log(`[FlowAI] No steps provided in request`);
    return res.status(400).json({ error: "Missing workflow steps" });
  }
  try {
    // Pass pageUrl to execute workflow on the correct page
    const result = await executeWorkflow({ url, pageUrl, steps });
    console.log(`[FlowAI] Execution complete, returning result: ${result.status}`);
    res.json(result);
  } catch (err) {
    console.error(`[FlowAI] Execute workflow error:`, err?.message);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Tracked run: crawl + form-test + persist + diff vs previous run
app.post("/api/runs", async (req, res) => {
  const { url, maxPages = 30, trigger = "manual" } = req.body || {};
  console.log(`[API] POST /api/runs received body:`, JSON.stringify(req.body));
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Missing or invalid URL" });
  }
  if (!isDbConfigured()) {
    return res.status(503).json({ error: "Supabase not configured" });
  }
  try {
    const result = await runFullSiteTest({ url, maxPages, trigger });
    res.json(result);
  } catch (err) {
    console.error(`[FlowAI] Run failed:`, err?.message);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

app.get("/api/runs", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("runs")
      .select("id, site_id, started_at, finished_at, status, summary, sites(base_url, name)")
      .order("started_at", { ascending: false })
      .limit(50);
    if (error) throw error;
    res.json({ runs: data });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/runs/:id", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("runs")
      .select("*, sites(*)")
      .eq("id", req.params.id)
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/runs/:id/results", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("entity_results")
      .select("*, entities(*)")
      .eq("run_id", req.params.id);
    if (error) throw error;
    res.json({ results: data });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/runs/:id/changes", async (req, res) => {
  try {
    const changes = await listChangesForRun(req.params.id);
    const grouped = {
      regressed: changes.filter((c) => c.change_type === "regressed"),
      fixed: changes.filter((c) => c.change_type === "fixed"),
      structural: changes.filter((c) =>
        ["selector_changed", "fields_added", "fields_removed", "submit_changed"].includes(
          c.change_type
        )
      ),
      new: changes.filter((c) => c.change_type === "new"),
      gone: changes.filter((c) => c.change_type === "gone"),
    };
    res.json(grouped);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

// Bug Prioritization: list bugs across sites, with filters
app.get("/api/bugs", async (req, res) => {
  try {
    const { siteId, status = "open", severity, kind, limit = 200 } = req.query;
    let q = getDb()
      .from("bugs")
      .select("*, sites(base_url, name)")
      .order("priority_score", { ascending: false })
      .limit(Number(limit));
    if (siteId) q = q.eq("site_id", siteId);
    if (status && status !== "all") q = q.eq("status", status);
    if (severity && severity !== "all") q = q.eq("severity", severity);
    if (kind && kind !== "all") q = q.eq("kind", kind);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ bugs: data });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/bugs/:id", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("bugs")
      .select("*, sites(base_url, name)")
      .eq("id", req.params.id)
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.post("/api/bugs/:id/resolve", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("bugs")
      .update({ status: "resolved" })
      .eq("id", req.params.id)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.post("/api/bugs/:id/ignore", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("bugs")
      .update({ status: "ignored" })
      .eq("id", req.params.id)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

/* ---------------------------- Reports ---------------------------- */

/* ---------------------------- Site Credentials ---------------------------- */

// User-supplied credentials for a site (email / password / name).
// Used by auth templates so users can demo on sites they have real accounts on.
app.get("/api/sites/:id/credentials", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("sites")
      .select("credentials")
      .eq("id", req.params.id)
      .single();
    if (error) throw error;
    res.json(data?.credentials || {});
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.patch("/api/sites/:id/credentials", async (req, res) => {
  const { email, password, name } = req.body || {};
  try {
    const update = {};
    if (typeof email === "string") update.email = email;
    if (typeof password === "string") update.password = password;
    if (typeof name === "string") update.name = name;
    const { data, error } = await getDb()
      .from("sites")
      .update({ credentials: update })
      .eq("id", req.params.id)
      .select("credentials")
      .single();
    if (error) throw error;
    res.json(data?.credentials || {});
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

/* ---------------------------- Workflow Discovery & Execution ---------------------------- */

// One call returns the unified list of testable workflows for a site:
// templated (with steps) + AI-discovered (steps generated lazily on Run).
app.get("/api/sites/:id/workflows/discover", async (req, res) => {
  try {
    const db = getDb();
    const { data: site, error: e1 } = await db
      .from("sites")
      .select("*")
      .eq("id", req.params.id)
      .single();
    if (e1) throw e1;

    const workflows = await discoverAllWorkflows(Number(req.params.id), site.base_url);
    res.json({ siteId: Number(req.params.id), workflows });
  } catch (err) {
    console.error("[API] discover failed:", err?.message);
    res.status(500).json({ error: err?.message });
  }
});

// Execute a discovered workflow. Accepts the workflow object as the request body
// (no DB record needed for AI-discovered ones — they're transient until run).
//   - If body.steps is provided → executes directly
//   - Otherwise generates via customWorkflowGenerator using body.goal + body.startUrl
app.post("/api/sites/:id/workflows/run-discovered", async (req, res) => {
  const { type, name, startUrl, steps, goal } = req.body || {};
  if (!startUrl || !name) {
    return res.status(400).json({ error: "name and startUrl are required" });
  }
  try {
    const siteId = Number(req.params.id);
    const db = getDb();
    const { data: site, error: e1 } = await db
      .from("sites")
      .select("*")
      .eq("id", siteId)
      .single();
    if (e1) throw e1;

    let finalSteps = Array.isArray(steps) && steps.length > 0 ? steps : null;
    let generated = false;

    if (!finalSteps) {
      console.log(`[API] generating steps for AI workflow "${name}" via Gemini...`);
      try {
        const gen = await generateCustomWorkflow({
          siteId,
          goal: goal || `${name} workflow`,
          startUrl,
        });
        finalSteps = gen.steps;
        generated = true;
      } catch (genErr) {
        const msg = genErr?.message || "";
        if (msg.includes("429") || msg.toLowerCase().includes("quota")) {
          return res.status(429).json({
            error:
              "Gemini free-tier quota hit (20 requests/day). Wait a few minutes or come back tomorrow — templated workflows still work fine.",
          });
        }
        throw genErr;
      }
    }

    const profile = await getSiteProfile(siteId);

    // Apply user-stored credentials (if any) so auth-related fills use real creds
    const creds = await loadSiteCredentials(siteId);
    finalSteps = applyCredentialsToSteps(finalSteps, creds);

    // Defensive: if the AI-generated step list doesn't begin with a navigate,
    // inject one to the workflow's startUrl. Without this, fill/click steps
    // run against about:blank and fail. The customWorkflowGenerator's prompt
    // asks for navigate first, but the model doesn't always comply.
    if (finalSteps.length > 0 && finalSteps[0].type !== "navigate" && startUrl) {
      try {
        const startPath = new URL(startUrl).pathname + new URL(startUrl).search;
        finalSteps = [
          {
            id: "auto-navigate",
            type: "navigate",
            description: `Open ${startUrl}`,
            to: { urlPath: startPath || "/" },
          },
          ...finalSteps,
        ];
        console.log(`[API] Auto-prepended navigate step to ${startUrl}`);
      } catch {}
    }

    // Defensive: if the workflow has fill steps followed directly by an
    // assert/wait (no submit between), inject an Enter keypress on the LAST
    // filled input. Pressing Enter on a form input natively submits THAT form
    // — much more reliable than guessing which button is the submit.
    {
      const repaired = [];
      for (let i = 0; i < finalSteps.length; i++) {
        const s = finalSteps[i];
        repaired.push(s);
        const next = finalSteps[i + 1];
        const isFill = s.type === "fill" || s.type === "fillStrategy";
        const nextIsAssertOrWait = next && (next.type === "assert" || next.type === "wait");
        const noClickAhead = !finalSteps
          .slice(i + 1)
          .some((later) => later.type === "click" || later.type === "keypress" || later.type === "keypressStrategy");
        if (isFill && nextIsAssertOrWait && noClickAhead && s.selector) {
          repaired.push({
            id: `auto-submit-${i}`,
            type: "keypress",
            description: "Auto-injected Enter to submit form (no explicit submit step in workflow)",
            selector: s.selector,
            key: "Enter",
            waitAfter: 2500,
          });
          console.log(`[API] Auto-injected Enter keypress on ${s.selector} (no submit in workflow)`);
          break; // only do this once
        }
      }
      finalSteps = repaired;
    }

    const fakeTemplate = {
      id: `discovered-${type || "workflow"}`,
      name,
      platform: "discovered",
      goal: type || "workflow",
      steps: finalSteps,
    };

    const exec = await executeTemplate(fakeTemplate, profile, site.base_url);

    // If this was a signup workflow and it passed, save the creds we used so
    // a later login workflow has matching credentials. Skip if user already
    // provided real ones (don't overwrite).
    if (exec.status === "pass" && /signup|register/i.test(type || "") && !creds.email) {
      const extracted = extractCredsFromSteps(finalSteps);
      if (extracted.email && extracted.password) {
        await saveSiteCredentials(siteId, extracted);
        console.log(`[API] Saved test credentials from signup → reusable for login`);
      }
    }

    res.json({
      execution: exec,
      generatedSteps: generated ? finalSteps : null,
    });
  } catch (err) {
    console.error("[API] run-discovered failed:", err?.message);
    res.status(500).json({ error: err?.message });
  }
});

/* ---------------------------- Custom Workflows ---------------------------- */

// List custom workflows for a site
app.get("/api/sites/:id/workflows", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("custom_workflows")
      .select("*")
      .eq("site_id", req.params.id)
      .order("created_at", { ascending: false });
    if (error) throw error;
    res.json({ workflows: data });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

// Generate steps via AI (preview before saving)
app.post("/api/sites/:id/workflows/generate", async (req, res) => {
  const { goal, startUrl } = req.body || {};
  if (!goal || !startUrl) return res.status(400).json({ error: "goal and startUrl required" });
  try {
    const result = await generateCustomWorkflow({
      siteId: Number(req.params.id),
      goal,
      startUrl,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

// Create a new custom workflow (typically called after preview)
app.post("/api/sites/:id/workflows", async (req, res) => {
  const { name, goal, startUrl, steps } = req.body || {};
  if (!name || !goal || !Array.isArray(steps) || steps.length === 0) {
    return res.status(400).json({ error: "name, goal, and steps[] required" });
  }
  try {
    const { data, error } = await getDb()
      .from("custom_workflows")
      .insert({
        site_id: Number(req.params.id),
        name,
        goal,
        start_url: startUrl || null,
        steps,
      })
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

// Update steps (after manual edit)
app.patch("/api/workflows/:id", async (req, res) => {
  const allowed = ["name", "goal", "start_url", "steps"];
  const update = {};
  for (const k of allowed) if (k in (req.body || {})) update[k] = req.body[k];
  update.updated_at = new Date().toISOString();
  try {
    const { data, error } = await getDb()
      .from("custom_workflows")
      .update(update)
      .eq("id", req.params.id)
      .select()
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.delete("/api/workflows/:id", async (req, res) => {
  try {
    const { error } = await getDb()
      .from("custom_workflows")
      .delete()
      .eq("id", req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

// Execute a saved custom workflow (uses the same templateExecutor as templates)
app.post("/api/workflows/:id/execute", async (req, res) => {
  try {
    const db = getDb();
    const { data: wf, error: wfErr } = await db
      .from("custom_workflows")
      .select("*, sites(*)")
      .eq("id", req.params.id)
      .single();
    if (wfErr) throw wfErr;
    if (!wf) return res.status(404).json({ error: "workflow not found" });

    const profile = await getSiteProfile(wf.site_id);

    const fakeTemplate = {
      id: `custom-${wf.id}`,
      name: wf.name,
      platform: "custom",
      goal: wf.goal,
      steps: wf.steps,
    };

    const exec = await executeTemplate(fakeTemplate, profile, wf.sites.base_url);

    // Update last-execution metadata on the workflow
    await db
      .from("custom_workflows")
      .update({
        last_status: exec.status,
        last_executed_at: new Date().toISOString(),
      })
      .eq("id", wf.id);

    res.json({ workflow: wf, execution: exec });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

/* ---------------------------- Site Profiles ---------------------------- */

app.get("/api/sites/:id/profile", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("site_profiles")
      .select("*, sites(*)")
      .eq("site_id", req.params.id)
      .maybeSingle();
    if (error) throw error;
    res.json(data || { profile: null });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/sites", async (req, res) => {
  try {
    const { data, error } = await getDb()
      .from("sites")
      .select("*, site_profiles(platform, pages_by_role, generated_at)")
      .order("id", { ascending: false });
    if (error) throw error;
    res.json({ sites: data });
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

// Reconstruct FlowGenerator-friendly data shape for a finished tracked run.
// Lets the Testing Center pre-populate without re-running individual tests.
app.get("/api/runs/:id/center-data", async (req, res) => {
  try {
    const db = getDb();
    const runId = req.params.id;

    const { data: run, error: runErr } = await db
      .from("runs")
      .select("*, sites(*)")
      .eq("id", runId)
      .single();
    if (runErr) throw runErr;

    const { data: rows, error: rErr } = await db
      .from("entity_results")
      .select("*, entities(*)")
      .eq("run_id", runId);
    if (rErr) throw rErr;

    const byKind = { form: [], button: [], workflow: [], link: [], perf: [], responsive: [] };
    for (const r of rows || []) {
      const k = r.entities?.kind;
      if (byKind[k]) byKind[k].push(r);
    }

    const baseUrl = run.sites?.base_url || "";

    // ---- formTestResults (array; frontend converts to Map by url) ----
    const formTestResults = byKind.form.map((r) => {
      const snap = r.snapshot || {};
      const statusMap = { pass: "passed", fail: "failed", inconclusive: "inconclusive", error: "error" };
      return {
        url: r.entities.url,
        title: r.entities.label || snap.title || "",
        status: statusMap[r.status] || r.status,
        aiPlan: snap.fields?.length
          ? {
              fillActions: snap.fields.map((f) => ({
                selector: f.selector || "",
                value: f.value || "",
                description: f.description || f.label || f.name || "",
              })),
              submitSelector: snap.submitSelector,
              submitDescription: snap.submitDescription,
            }
          : null,
        aiAnalysis: snap.aiAnalysis || null,
        filledFields: snap.fields || [],
        error: snap.error || r.reason || null,
        submitClicked: true,
      };
    });

    // ---- linkResults ----
    const linkRows = byKind.link.map((r) => {
      const snap = r.snapshot || {};
      return {
        url: r.entities.url,
        status: snap.status || 0,
        statusText: snap.statusText || "",
        ok: r.status === "pass",
        redirected: !!snap.redirected,
        finalUrl: snap.finalUrl || null,
        isInternal: snap.isInternal,
        isExternal: snap.isInternal === false,
        error: r.reason || null,
      };
    });
    const linkResults = {
      total: linkRows.length,
      tested: linkRows.length,
      working: linkRows.filter((l) => l.ok && !l.redirected),
      broken: linkRows.filter((l) => !l.ok && (l.status >= 400 || l.status === 0)),
      redirected: linkRows.filter((l) => l.redirected),
      errors: linkRows.filter((l) => l.error && !l.status),
      summary: { working: 0, broken: 0, redirected: 0, errors: 0 },
    };
    linkResults.summary = {
      working: linkResults.working.length,
      broken: linkResults.broken.length,
      redirected: linkResults.redirected.length,
      errors: linkResults.errors.length,
    };

    // ---- perfResults ----
    const perfArr = byKind.perf.map((r) => {
      const s = r.snapshot || {};
      return {
        url: r.entities.url,
        metrics: s.metrics || {},
        scores: s.scores || {},
        overallScore: s.overallScore || 0,
        status: s.status || r.status,
        issues: s.issues || [],
        resources: s.resources || { total: { count: 0, size: 0 }, byType: {} },
      };
    });
    const avg = (arr, k) =>
      arr.length === 0
        ? 0
        : Math.round(arr.reduce((a, x) => a + (x.metrics?.[k] || 0), 0) / arr.length);
    const perfResults = {
      results: perfArr,
      summary: {
        total: perfArr.length,
        good: perfArr.filter((r) => r.status === "good").length,
        needsImprovement: perfArr.filter((r) => r.status === "needs-improvement").length,
        poor: perfArr.filter((r) => r.status === "poor").length,
        errors: perfArr.filter((r) => r.status === "error").length,
        averageScore:
          perfArr.length === 0
            ? 0
            : Math.round(
                perfArr.reduce((a, r) => a + (r.overallScore || 0), 0) / perfArr.length
              ),
        averageMetrics: {
          LCP: avg(perfArr, "LCP"),
          FCP: avg(perfArr, "FCP"),
          CLS: parseFloat(
            (
              perfArr.reduce((a, r) => a + (r.metrics?.CLS || 0), 0) /
              Math.max(perfArr.length, 1)
            ).toFixed(3)
          ),
          TTFB: avg(perfArr, "TTFB"),
          PageSize: avg(perfArr, "PageSize"),
        },
      },
      thresholds: {},
    };

    // ---- respResults ----
    const respArr = byKind.responsive.map((r) => {
      const s = r.snapshot || {};
      return {
        url: r.entities.url,
        status: s.status || r.status,
        issues: s.issues || [],
        screenshots: s.screenshots || {},
        viewports: s.viewports || {},
      };
    });
    const respResults = {
      results: respArr,
      summary: {
        total: respArr.length,
        passed: respArr.filter((r) => r.status === "pass").length,
        warnings: respArr.filter((r) => r.status === "warning").length,
        failed: respArr.filter((r) => r.status === "fail").length,
        errors: respArr.filter((r) => r.status === "error").length,
      },
      viewportsTested: ["mobile", "tablet", "desktop"],
    };

    // ---- crawl reconstruction (URLs touched by this run) ----
    const urlSet = new Set();
    for (const r of rows || []) {
      if (r.entities?.url) urlSet.add(r.entities.url);
    }
    const formUrls = new Set(byKind.form.map((r) => r.entities.url));
    const crawlResult = {
      startUrl: baseUrl,
      totalPages: run.summary?.crawl?.totalPages || urlSet.size,
      pagesWithForms: run.summary?.crawl?.pagesWithForms || formUrls.size,
      results: Array.from(urlSet).map((u) => ({
        url: u,
        title: "",
        forms: formUrls.has(u) ? 1 : 0,
        inputs: 0,
        buttons: 0,
        hasForm: formUrls.has(u),
        links: [],
      })),
    };

    // ---- formDetection ----
    const formDetection = {
      totalPages: crawlResult.totalPages,
      pagesWithForms: byKind.form.length,
      formPages: byKind.form.map((r) => ({
        url: r.entities.url,
        title: r.entities.label || "",
        forms: 1,
        inputs: r.snapshot?.fields?.length || 0,
        buttons: 1,
      })),
    };

    // ---- detectedWorkflows (template + legacy workflow entities) ----
    const detectedWorkflows = byKind.workflow.map((r) => {
      const s = r.snapshot || {};
      const execStatus = s.execStatus || r.status; // 'passed' | 'failed' | 'inconclusive' | 'pass' | 'fail'
      const normalized =
        execStatus === "pass" || execStatus === "passed"
          ? "passed"
          : execStatus === "fail" || execStatus === "failed"
          ? "failed"
          : execStatus === "inconclusive"
          ? "inconclusive"
          : "error";
      return {
        id: `entity-${r.entities.id}`,
        type: s.type || "workflow",
        name: s.name || r.entities.label || "Workflow",
        description: s.description || "",
        available: true,
        confidence: s.confidence ?? (s.execConfidence ? Math.round(s.execConfidence * 100) : 80),
        reason: r.reason || "",
        pageUrl: s.pageUrl || r.entities.url || null,
        pageTitle: null,
        fields: (s.steps || []).map((st) => st.description || st.action).filter(Boolean).slice(0, 6),
        steps: (s.steps || []).map((st, i) => ({
          index: st.index || i + 1,
          action: st.action || "",
          selector: st.selector || "",
          value: st.value || "",
          description: st.description || "",
        })),
        // Extra metadata for displaying last execution status (frontend may ignore)
        lastExecution: {
          status: normalized,
          reason: r.reason || null,
          ranAt: r.created_at,
        },
      };
    });

    res.json({
      runId: Number(runId),
      siteId: run.site_id,
      url: baseUrl,
      summary: run.summary,
      crawlResult,
      formDetection,
      formTestResults,
      linkResults,
      perfResults,
      respResults,
      detectedWorkflows,
    });
  } catch (err) {
    console.error("[API] center-data failed:", err?.message);
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/runs/:id/report.json", async (req, res) => {
  try {
    const report = await buildRunReport(req.params.id);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/runs/:id/report.html", async (req, res) => {
  try {
    const report = await buildRunReport(req.params.id);
    const html = renderRunReportHtml(report);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (err) {
    res.status(500).send(`<pre>${err?.message || err}</pre>`);
  }
});

app.get("/api/runs/:id/report.pdf", async (req, res) => {
  try {
    const report = await buildRunReport(req.params.id);
    const html = renderRunReportHtml(report);
    const pdf = await renderRunReportPdf(html);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="flowai-run-${req.params.id}.pdf"`
    );
    res.send(pdf);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

app.get("/api/runs/:id/report.csv", async (req, res) => {
  try {
    const report = await buildRunReport(req.params.id);
    const csv = renderRunReportCsv(report);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="flowai-run-${req.params.id}.csv"`
    );
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err?.message });
  }
});

const PORT = process.env.PORT || 5001;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});



