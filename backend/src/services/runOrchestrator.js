import { crawlWebsiteIntelligent } from "./crawler.js";
import { detectFormsFromCrawl } from "./workflowDetection.js";
import { testForms } from "./formTester.js";
import { testStandaloneButtons } from "./buttonTester.js";
import { testLinks } from "./linkTester.js";
import { testPerformance } from "./performanceTester.js";
import { testResponsive } from "./responsiveTester.js";
import { discoverWorkflows, executeWorkflow } from "./workflowEngine.js";
import {
  upsertSite,
  startRun,
  finishRun,
  upsertEntity,
  recordResult,
  buildFormKey,
  buildButtonKey,
  buildLinkKey,
  buildWorkflowKey,
  buildPerfKey,
  buildResponsiveKey,
} from "./runStore.js";
import { computeRunChanges } from "./diffEngine.js";
import { scoreRunBugs } from "./bugScorer.js";
import { buildSiteProfile, getSiteProfile } from "./siteProfiler.js";
import { templatesForProfile } from "./workflowTemplates.js";
import { executeTemplate } from "./templateExecutor.js";

const MAX_PERF_PAGES = 3;
const MAX_RESPONSIVE_PAGES = 3;
const MAX_BUTTON_PAGES = 3;
const MAX_LINKS = 40;
const MIN_WORKFLOW_CONFIDENCE = 40;
const MAX_WORKFLOWS_TO_EXECUTE = 2;

/* -------------------------- helpers / snapshot builders -------------------------- */

function snapshotFromFormResult(r) {
  const rawInputs = r.extractedForm?.inputs || [];
  const fields = rawInputs.length
    ? rawInputs.map((i) => ({
        name: i.name || "",
        type: i.type || "text",
        selector: i.selector || "",
        label: i.label || "",
        placeholder: i.placeholder || "",
        required: !!i.required,
        description: i.name || i.label || i.placeholder || i.selector || "",
      }))
    : (r.aiPlan?.fillActions || []).map((a) => ({
        name: "",
        type: "text",
        selector: a.selector,
        description: a.description,
      }));

  const submitBtn =
    r.extractedForm?.buttons?.find((b) => b.type === "submit") ||
    r.extractedForm?.buttons?.[0] ||
    null;

  return {
    url: r.url,
    title: r.title,
    fields,
    submitSelector: r.aiPlan?.submitSelector || submitBtn?.selector || null,
    submitDescription: r.aiPlan?.submitDescription || submitBtn?.text || null,
    aiAnalysis: r.aiAnalysis || null,
    error: r.error || null,
    retryCount: r.retryCount || 0,
  };
}

function stableFormFieldIds(r) {
  const raw = r.extractedForm?.inputs || [];
  if (raw.length) {
    return raw
      .map((i) => i.name || i.id || i.label || i.placeholder || i.type || "")
      .filter(Boolean);
  }
  return (r.aiPlan?.fillActions || [])
    .map((a) => a.description || a.selector || "")
    .filter(Boolean);
}

/* -------------------------- persistence per entity kind -------------------------- */

async function persistFormResults(runId, siteId, formResults) {
  const all = [
    ...(formResults.passed || []).map((r) => ({ ...r, _bucket: "pass" })),
    ...(formResults.failed || []).map((r) => ({ ...r, _bucket: "fail" })),
    ...(formResults.inconclusive || []).map((r) => ({ ...r, _bucket: "inconclusive" })),
    ...(formResults.errors || []).map((r) => ({ ...r, _bucket: "error" })),
  ];
  console.log(`[Orch] persistFormResults: ${all.length} results`);
  for (const r of all) {
    try {
      const fieldIds = stableFormFieldIds(r);
      const key = buildFormKey(r.url, fieldIds);
      const entity = await upsertEntity({
        siteId, runId, kind: "form", key, url: r.url, label: r.title || r.url,
      });
      await recordResult({
        runId,
        entityId: entity.id,
        status: r._bucket,
        reason: r.error || r.aiAnalysis?.reason || null,
        snapshot: snapshotFromFormResult(r),
      });
    } catch (err) {
      console.error(`[Orch] form persist failed for ${r.url}:`, err?.message);
    }
  }
}

async function persistButtonResults(runId, siteId, buttonResults) {
  console.log(`[Orch] persistButtonResults: ${buttonResults.length} results`);
  for (const b of buttonResults) {
    try {
      const key = buildButtonKey(b.url, b.label, b.selector);
      const entity = await upsertEntity({
        siteId, runId, kind: "button", key, url: b.url, label: b.label,
      });
      await recordResult({
        runId,
        entityId: entity.id,
        status: b.status === "missing" ? "missing" : b.status,
        reason: b.reason || b.error || null,
        snapshot: {
          url: b.url,
          label: b.label,
          selector: b.selector,
          tag: b.tag,
          href: b.href || null,
          beforeUrl: b.beforeUrl,
          afterUrl: b.afterUrl,
          dirty: b.dirty,
          reason: b.reason || null,
        },
      });
    } catch (err) {
      console.error(`[Orch] button persist failed for ${b.url} (${b.label}):`, err?.message);
    }
  }
}

async function persistWorkflowResults(runId, siteId, workflowResults) {
  console.log(`[Orch] persistWorkflowResults: ${workflowResults.length} results`);
  for (const w of workflowResults) {
    try {
      const key = buildWorkflowKey(w.type, w.pageUrl);
      const entity = await upsertEntity({
        siteId, runId, kind: "workflow", key, url: w.pageUrl, label: w.name,
      });
      const status =
        w.execution?.status === "passed"
          ? "pass"
          : w.execution?.status === "failed"
          ? "fail"
          : w.execution?.status === "inconclusive"
          ? "inconclusive"
          : "error";
      await recordResult({
        runId,
        entityId: entity.id,
        status,
        reason: w.execution?.reason || w.execution?.error || null,
        snapshot: {
          type: w.type,
          name: w.name,
          description: w.description,
          pageUrl: w.pageUrl,
          confidence: w.confidence,
          stepCount: (w.steps || []).length,
          // Persist the steps so we can diff selector/value drift across runs
          steps: (w.steps || []).map((s) => ({
            index: s.index,
            action: s.action,
            selector: s.selector,
            value: s.value,
            description: s.description,
          })),
          execStatus: w.execution?.status,
          execConfidence: w.execution?.confidence,
        },
      });
    } catch (err) {
      console.error(`[Orch] workflow persist failed for ${w.type}:`, err?.message);
    }
  }
}

async function persistLinkResults(runId, siteId, linkResults) {
  const all = [
    ...(linkResults.broken || []).map((l) => ({ ...l, _bucket: "fail" })),
    ...(linkResults.errors || []).map((l) => ({ ...l, _bucket: "error" })),
    ...(linkResults.redirected || []).map((l) => ({ ...l, _bucket: "pass" })),
    ...(linkResults.working || []).map((l) => ({ ...l, _bucket: "pass" })),
  ];
  console.log(`[Orch] persistLinkResults: ${all.length} results`);
  for (const l of all) {
    try {
      const key = buildLinkKey(l.url);
      const entity = await upsertEntity({
        siteId, runId, kind: "link", key, url: l.url, label: l.url,
      });
      await recordResult({
        runId,
        entityId: entity.id,
        status: l._bucket,
        reason: l.error || l.statusText || null,
        snapshot: {
          url: l.url,
          status: l.status,
          statusText: l.statusText,
          redirected: !!l.redirected,
          finalUrl: l.finalUrl || null,
          isInternal: !!l.isInternal,
        },
      });
    } catch (err) {
      console.error(`[Orch] link persist failed for ${l.url}:`, err?.message);
    }
  }
}

async function persistPerfResults(runId, siteId, perfPayload) {
  const results = perfPayload?.results || [];
  console.log(`[Orch] persistPerfResults: ${results.length} results`);
  for (const r of results) {
    try {
      const key = buildPerfKey(r.url);
      const entity = await upsertEntity({
        siteId, runId, kind: "perf", key, url: r.url, label: r.url,
      });
      const status =
        r.status === "error"
          ? "error"
          : r.status === "good"
          ? "pass"
          : r.status === "needs-improvement"
          ? "inconclusive"
          : "fail";
      await recordResult({
        runId,
        entityId: entity.id,
        status,
        reason: r.error || (r.issues?.[0]?.message ?? null),
        snapshot: {
          url: r.url,
          metrics: r.metrics || {},
          scores: r.scores || {},
          overallScore: r.overallScore || 0,
          status: r.status,
          issues: r.issues || [],
        },
      });
    } catch (err) {
      console.error(`[Orch] perf persist failed for ${r.url}:`, err?.message);
    }
  }
}

async function persistResponsiveResults(runId, siteId, respPayload) {
  const results = respPayload?.results || [];
  console.log(`[Orch] persistResponsiveResults: ${results.length} results`);
  for (const r of results) {
    try {
      const key = buildResponsiveKey(r.url);
      const entity = await upsertEntity({
        siteId, runId, kind: "responsive", key, url: r.url, label: r.url,
      });
      const status =
        r.status === "error"
          ? "error"
          : r.status === "pass"
          ? "pass"
          : r.status === "warning"
          ? "inconclusive"
          : "fail";
      await recordResult({
        runId,
        entityId: entity.id,
        status,
        reason: r.error || (r.issues?.[0]?.message ?? null),
        snapshot: {
          url: r.url,
          status: r.status,
          issues: r.issues || [],
          screenshots: r.screenshots || {},
        },
        screenshotPath: r.screenshots?.desktop || r.screenshots?.mobile || null,
      });
    } catch (err) {
      console.error(`[Orch] responsive persist failed for ${r.url}:`, err?.message);
    }
  }
}

/* -------------------------- main entry point -------------------------- */

export async function runFullSiteTest({ url, maxPages = 30, trigger = "manual" }) {
  console.log(`[Orch] === Starting tracked run for: ${url} ===`);
  const site = await upsertSite(url);
  console.log(`[Orch] Site: id=${site.id} base_url=${site.base_url}`);
  const run = await startRun(site.id, trigger);
  console.log(`[Orch] Run: id=${run.id}`);

  const summary = {
    crawl: { totalPages: 0, pagesWithForms: 0 },
    forms: { passed: 0, failed: 0, inconclusive: 0, errors: 0 },
    buttons: { tested: 0, passed: 0, failed: 0, errors: 0 },
    workflows: { discovered: 0, executed: 0, passed: 0, failed: 0 },
    links: { working: 0, broken: 0, redirected: 0, errors: 0 },
    perf: { tested: 0, good: 0, needsImprovement: 0, poor: 0 },
    responsive: { tested: 0, passed: 0, warnings: 0, failed: 0 },
  };

  try {
    // 1. Crawl
    console.log(`[Orch] [1/7] Crawling...`);
    const crawl = await crawlWebsiteIntelligent(url, 3, Number(maxPages));
    summary.crawl = {
      totalPages: crawl.totalPages,
      pagesWithForms: crawl.pagesWithForms,
    };
    console.log(`[Orch]   crawl done: ${crawl.totalPages} pages, ${crawl.pagesWithForms} with forms`);

    // Choose representative pages for downstream testers
    const allPageUrls = (crawl.results || []).map((r) => r.url);
    const formPageUrls = (crawl.results || []).filter((p) => p.hasForm).map((p) => p.url);
    const homeUrl = allPageUrls[0] || url;
    const buttonTargets = Array.from(new Set([homeUrl, ...formPageUrls])).slice(0, MAX_BUTTON_PAGES);
    const perfTargets = Array.from(new Set([homeUrl, ...formPageUrls, ...allPageUrls])).slice(0, MAX_PERF_PAGES);
    const responsiveTargets = perfTargets.slice(0, MAX_RESPONSIVE_PAGES);

    // 1.5 Site profile — build once, or refresh if older than 7 days
    let siteProfile = null;
    try {
      const existing = await getSiteProfile(site.id);
      const ageMs = existing ? Date.now() - new Date(existing.generated_at).getTime() : Infinity;
      const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
      if (!existing || ageMs > SEVEN_DAYS) {
        console.log(`[Orch] [1.5] Building site profile (${existing ? "refresh" : "first time"})...`);
        siteProfile = await buildSiteProfile(site.id, url, crawl.results || []);
        summary.profile = {
          platform: siteProfile.platform,
          roles: Object.keys(siteProfile.pages_by_role || {}),
        };
      } else {
        siteProfile = existing;
        summary.profile = {
          platform: existing.platform,
          roles: Object.keys(existing.pages_by_role || {}),
          cached: true,
        };
        console.log(`[Orch] [1.5] Using cached profile (platform=${existing.platform}, ${Math.floor(ageMs / 3600000)}h old)`);
      }
    } catch (err) {
      console.error(`[Orch] site profile failed:`, err?.message);
    }

    // 2. Forms
    console.log(`[Orch] [2/7] Detecting + testing forms...`);
    const detection = await detectFormsFromCrawl(crawl);
    const formResults =
      detection.formPages.length > 0
        ? await testForms(detection.formPages)
        : { passed: [], failed: [], inconclusive: [], errors: [] };
    summary.forms = {
      passed: formResults.passed?.length || 0,
      failed: formResults.failed?.length || 0,
      inconclusive: formResults.inconclusive?.length || 0,
      errors: formResults.errors?.length || 0,
    };
    await persistFormResults(run.id, site.id, formResults);

    // 3. Standalone buttons
    console.log(`[Orch] [3/7] Testing standalone buttons on ${buttonTargets.length} pages...`);
    let buttonResults = [];
    try {
      buttonResults = await testStandaloneButtons(buttonTargets);
    } catch (err) {
      console.error(`[Orch] button stage failed:`, err?.message);
    }
    summary.buttons = {
      tested: buttonResults.length,
      passed: buttonResults.filter((b) => b.status === "pass").length,
      failed: buttonResults.filter((b) => b.status === "fail").length,
      errors: buttonResults.filter((b) => b.status === "error" || b.status === "missing").length,
    };
    await persistButtonResults(run.id, site.id, buttonResults);

    // 4. Workflows — template-based for known platforms, AI-fallback otherwise
    console.log(`[Orch] [4/7] Workflows...`);
    let workflowEntities = [];
    const applicableTemplates = templatesForProfile(siteProfile);
    summary.workflows.discovered = applicableTemplates.length;

    if (applicableTemplates.length > 0) {
      console.log(`[Orch]   platform=${siteProfile.platform}, ${applicableTemplates.length} template(s) applicable`);
      const toExecute = applicableTemplates.slice(0, MAX_WORKFLOWS_TO_EXECUTE);
      for (const tpl of toExecute) {
        try {
          const exec = await executeTemplate(tpl, siteProfile, url);
          workflowEntities.push({
            type: tpl.goal,
            name: tpl.name,
            description: tpl.description,
            pageUrl: url,
            confidence: 100,
            steps: exec.steps,
            execution: {
              status: exec.status === "pass" ? "passed" : exec.status === "fail" ? "failed" : "error",
              reason: exec.failedAt ? `Failed at step: ${exec.failedAt}` : null,
              confidence: exec.aiFallbacksUsed > 0 ? 0.7 : 0.95,
            },
          });
          summary.workflows.executed++;
          if (exec.status === "pass") summary.workflows.passed++;
          else summary.workflows.failed++;
        } catch (err) {
          console.error(`[Orch]   template execution failed (${tpl.name}):`, err?.message);
          workflowEntities.push({
            type: tpl.goal,
            name: tpl.name,
            description: tpl.description,
            pageUrl: url,
            confidence: 0,
            steps: [],
            execution: { status: "failed", error: err?.message },
          });
          summary.workflows.executed++;
          summary.workflows.failed++;
        }
      }
    } else {
      // Fallback: keyword-based discovery (legacy path) for unknown platforms
      console.log(`[Orch]   platform=${siteProfile?.platform || "unknown"}, falling back to AI discovery`);
      try {
        const discovery = await discoverWorkflows({ url, maxPages: 8 });
        const detected = (discovery?.detectedWorkflows || []).filter(
          (w) => (w.confidence ?? 0) >= MIN_WORKFLOW_CONFIDENCE
        );
        summary.workflows.discovered = discovery?.detectedWorkflows?.length || 0;

        const toExecute = detected.slice(0, MAX_WORKFLOWS_TO_EXECUTE);
        for (const wf of toExecute) {
          if (!wf.steps || wf.steps.length === 0) continue;
          try {
            const exec = await executeWorkflow({ url, pageUrl: wf.pageUrl, steps: wf.steps });
            workflowEntities.push({ ...wf, execution: exec });
            summary.workflows.executed++;
            if (exec.status === "passed") summary.workflows.passed++;
            if (exec.status === "failed") summary.workflows.failed++;
          } catch (err) {
            workflowEntities.push({ ...wf, execution: { status: "failed", error: err?.message } });
            summary.workflows.executed++;
            summary.workflows.failed++;
          }
        }
      } catch (err) {
        console.error(`[Orch] workflow stage failed:`, err?.message);
      }
    }
    await persistWorkflowResults(run.id, site.id, workflowEntities);

    // 5. Links
    console.log(`[Orch] [5/7] Testing links...`);
    let linkResults = { broken: [], errors: [], redirected: [], working: [] };
    try {
      linkResults = await testLinks(crawl, { testExternal: false, maxLinks: MAX_LINKS });
    } catch (err) {
      console.error(`[Orch] link stage failed:`, err?.message);
    }
    summary.links = {
      working: linkResults.working?.length || 0,
      broken: linkResults.broken?.length || 0,
      redirected: linkResults.redirected?.length || 0,
      errors: linkResults.errors?.length || 0,
    };
    await persistLinkResults(run.id, site.id, linkResults);

    // 6. Performance
    console.log(`[Orch] [6/7] Testing performance on ${perfTargets.length} pages...`);
    let perfPayload = { results: [] };
    try {
      perfPayload = await testPerformance(perfTargets);
    } catch (err) {
      console.error(`[Orch] perf stage failed:`, err?.message);
    }
    summary.perf = {
      tested: perfPayload.results?.length || 0,
      good: perfPayload.results?.filter((r) => r.status === "good").length || 0,
      needsImprovement: perfPayload.results?.filter((r) => r.status === "needs-improvement").length || 0,
      poor: perfPayload.results?.filter((r) => r.status === "poor").length || 0,
    };
    await persistPerfResults(run.id, site.id, perfPayload);

    // 7. Responsive
    console.log(`[Orch] [7/7] Testing responsive on ${responsiveTargets.length} pages...`);
    let respPayload = { results: [] };
    try {
      respPayload = await testResponsive(responsiveTargets);
    } catch (err) {
      console.error(`[Orch] responsive stage failed:`, err?.message);
    }
    summary.responsive = {
      tested: respPayload.results?.length || 0,
      passed: respPayload.results?.filter((r) => r.status === "pass").length || 0,
      warnings: respPayload.results?.filter((r) => r.status === "warning").length || 0,
      failed: respPayload.results?.filter((r) => r.status === "fail").length || 0,
    };
    await persistResponsiveResults(run.id, site.id, respPayload);

    // Compute diffs vs previous run
    console.log(`[Orch] Computing diffs vs previous run...`);
    const changes = await computeRunChanges(run.id, site.id);
    summary.changes = {
      total: changes.length,
      regressed: changes.filter((c) => c.change_type === "regressed").length,
      fixed: changes.filter((c) => c.change_type === "fixed").length,
      structural: changes.filter((c) =>
        ["selector_changed", "fields_added", "fields_removed", "submit_changed"].includes(c.change_type)
      ).length,
      new: changes.filter((c) => c.change_type === "new").length,
      gone: changes.filter((c) => c.change_type === "gone").length,
    };
    console.log(`[Orch] Diff: ${JSON.stringify(summary.changes)}`);

    // Score bugs from this run's failures
    console.log(`[Orch] Scoring bugs...`);
    const bugScoring = await scoreRunBugs(run.id, site.id);
    summary.bugs = {
      open: bugScoring.open.length,
      resolved: bugScoring.resolved.length,
    };

    await finishRun(run.id, summary, "completed");
    console.log(`[Orch] === Run ${run.id} completed ===`);
    return { runId: run.id, siteId: site.id, summary };
  } catch (err) {
    console.error(`[Orch] Run failed:`, err?.message);
    await finishRun(run.id, { ...summary, error: err?.message }, "failed");
    throw err;
  }
}
