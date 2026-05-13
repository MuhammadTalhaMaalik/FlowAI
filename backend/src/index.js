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
    const perfResults = {
      results: byKind.perf.map((r) => {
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
      }),
      summary: null,
    };

    // ---- respResults ----
    const respResults = {
      results: byKind.responsive.map((r) => {
        const s = r.snapshot || {};
        return {
          url: r.entities.url,
          status: s.status || r.status,
          issues: s.issues || [],
          screenshots: s.screenshots || {},
          viewports: s.viewports || {},
        };
      }),
      summary: null,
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

    res.json({
      runId: Number(runId),
      url: baseUrl,
      summary: run.summary,
      crawlResult,
      formDetection,
      formTestResults,
      linkResults,
      perfResults,
      respResults,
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



