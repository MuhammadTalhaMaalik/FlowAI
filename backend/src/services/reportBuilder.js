import { getDb } from "../db.js";
import { launchBrowser } from "../browser.js";

/* -------------------------- data assembly -------------------------- */

export async function buildRunReport(runId) {
  const db = getDb();

  const { data: run, error: e1 } = await db
    .from("runs")
    .select("*, sites(*)")
    .eq("id", runId)
    .single();
  if (e1) throw e1;
  if (!run) throw new Error(`Run ${runId} not found`);

  const [resultsResp, changesResp, bugsResp] = await Promise.all([
    db
      .from("entity_results")
      .select("*, entities(*)")
      .eq("run_id", runId),
    db
      .from("changes")
      .select("*, entities(*)")
      .eq("run_id", runId),
    db
      .from("bugs")
      .select("*")
      .eq("site_id", run.site_id)
      .order("priority_score", { ascending: false }),
  ]);
  if (resultsResp.error) throw resultsResp.error;
  if (changesResp.error) throw changesResp.error;
  if (bugsResp.error) throw bugsResp.error;

  return {
    run,
    site: run.sites,
    results: resultsResp.data || [],
    changes: changesResp.data || [],
    bugs: bugsResp.data || [],
    generatedAt: new Date().toISOString(),
  };
}

/* -------------------------- HTML render -------------------------- */

function escapeHtml(s) {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function fmtDate(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function fmtDuration(start, end) {
  if (!start || !end) return "—";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${Math.round(ms / 100) / 10}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

function statusBadge(status) {
  const colors = {
    pass: "#16a34a",
    fail: "#dc2626",
    error: "#dc2626",
    inconclusive: "#ca8a04",
    missing: "#6b7280",
    skipped: "#6b7280",
  };
  const c = colors[status] || "#6b7280";
  return `<span class="badge" style="background:${c}1a;color:${c};border:1px solid ${c}40">${escapeHtml(status)}</span>`;
}

function severityBadge(sev) {
  const colors = {
    critical: "#dc2626",
    high: "#ea580c",
    medium: "#ca8a04",
    low: "#6b7280",
  };
  const c = colors[sev] || "#6b7280";
  return `<span class="badge" style="background:${c}1a;color:${c};border:1px solid ${c}40">${escapeHtml(sev)}</span>`;
}

function summaryCards(s) {
  const cell = (label, num, sub) => `
    <div class="card">
      <div class="card-num">${num ?? 0}</div>
      <div class="card-label">${label}</div>
      ${sub ? `<div class="card-sub">${sub}</div>` : ""}
    </div>`;
  return `
    ${cell("Forms passed", s.forms?.passed, `${s.forms?.failed || 0} failed · ${s.forms?.inconclusive || 0} inconclusive`)}
    ${cell("Buttons passed", s.buttons?.passed, `${s.buttons?.failed || 0} failed · ${s.buttons?.errors || 0} errors`)}
    ${cell("Workflows", s.workflows?.executed, `${s.workflows?.passed || 0} pass · ${s.workflows?.failed || 0} fail`)}
    ${cell("Links working", s.links?.working, `${s.links?.broken || 0} broken · ${s.links?.redirected || 0} redirected`)}
    ${cell("Perf good", s.perf?.good, `${s.perf?.needsImprovement || 0} needs improvement · ${s.perf?.poor || 0} poor`)}
    ${cell("Responsive pass", s.responsive?.passed, `${s.responsive?.warnings || 0} warnings · ${s.responsive?.failed || 0} fail`)}
  `;
}

function changesSection(changes) {
  if (!changes.length) {
    return `<p class="muted">No changes detected vs. the previous run.</p>`;
  }
  const groups = { regressed: [], fixed: [], structural: [], new: [], gone: [] };
  for (const c of changes) {
    if (c.change_type === "regressed") groups.regressed.push(c);
    else if (c.change_type === "fixed") groups.fixed.push(c);
    else if (c.change_type === "new") groups.new.push(c);
    else if (c.change_type === "gone") groups.gone.push(c);
    else groups.structural.push(c);
  }
  const renderGroup = (title, items, color) => {
    if (!items.length) return "";
    return `
      <h4 style="color:${color};margin-top:18px">${title} (${items.length})</h4>
      <table class="data">
        <thead><tr><th>Kind</th><th>Entity</th><th>Change</th></tr></thead>
        <tbody>
          ${items
            .map(
              (c) => `
            <tr>
              <td>${escapeHtml(c.entities?.kind || "")}</td>
              <td>
                <div>${escapeHtml(c.entities?.label || c.entities?.url || "—")}</div>
                ${c.entities?.url ? `<div class="muted small">${escapeHtml(c.entities.url)}</div>` : ""}
              </td>
              <td><code>${escapeHtml(JSON.stringify(c.detail || {}))}</code></td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  };
  return `
    ${renderGroup("Regressed", groups.regressed, "#dc2626")}
    ${renderGroup("Fixed", groups.fixed, "#16a34a")}
    ${renderGroup("Structural drift", groups.structural, "#ca8a04")}
    ${renderGroup("New entities", groups.new, "#0ea5e9")}
    ${renderGroup("Gone", groups.gone, "#6b7280")}
  `;
}

function bugsSection(bugs) {
  const open = bugs.filter((b) => b.status === "open");
  if (!open.length) {
    return `<p class="muted">No open bugs for this site.</p>`;
  }
  return `
    <table class="data">
      <thead>
        <tr><th>Severity</th><th>Kind</th><th>Title</th><th>Score</th><th>Seen</th></tr>
      </thead>
      <tbody>
        ${open
          .map(
            (b) => `
          <tr>
            <td>${severityBadge(b.severity)}</td>
            <td>${escapeHtml(b.kind)}</td>
            <td>
              <div>${escapeHtml(b.title)}</div>
              ${b.url ? `<div class="muted small">${escapeHtml(b.url)}</div>` : ""}
              ${typeof b.detail?.reason === "string" ? `<div class="muted small italic">${escapeHtml(b.detail.reason)}</div>` : ""}
            </td>
            <td class="num">${b.priority_score}</td>
            <td class="num">${b.occurrences}×</td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
}

function resultsSection(results) {
  if (!results.length) return `<p class="muted">No results.</p>`;
  const byKind = {};
  for (const r of results) {
    const k = r.entities?.kind || "other";
    if (!byKind[k]) byKind[k] = [];
    byKind[k].push(r);
  }
  return Object.entries(byKind)
    .map(([kind, items]) => {
      const failing = items.filter((r) => ["fail", "error", "missing"].includes(r.status)).length;
      return `
      <h4 style="margin-top:18px">${escapeHtml(kind)} <span class="muted small">(${items.length} tested, ${failing} failing)</span></h4>
      <table class="data">
        <thead><tr><th>Status</th><th>Label / URL</th><th>Reason</th></tr></thead>
        <tbody>
          ${items
            .map(
              (r) => `
            <tr>
              <td>${statusBadge(r.status)}</td>
              <td>
                <div>${escapeHtml(r.entities?.label || r.entities?.url || "—")}</div>
                ${r.entities?.url ? `<div class="muted small">${escapeHtml(r.entities.url)}</div>` : ""}
              </td>
              <td class="muted small">${escapeHtml(r.reason || "—")}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
    })
    .join("");
}

export function renderRunReportHtml(report) {
  const { run, site, results, changes, bugs, generatedAt } = report;
  const summary = run.summary || {};

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>FlowAI Report — Run ${run.id}</title>
<style>
  :root {
    --fg: #0f172a;
    --muted: #64748b;
    --border: #e2e8f0;
    --bg: #ffffff;
    --accent: #0f172a;
  }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--fg); margin: 0; padding: 40px; background: var(--bg); line-height: 1.5; }
  h1 { margin: 0 0 8px; font-size: 26px; }
  h2 { margin: 32px 0 12px; font-size: 20px; padding-bottom: 6px; border-bottom: 2px solid var(--border); }
  h4 { margin: 16px 0 8px; font-size: 15px; }
  .muted { color: var(--muted); }
  .small { font-size: 12px; }
  .italic { font-style: italic; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .header-meta { display: flex; gap: 24px; flex-wrap: wrap; color: var(--muted); font-size: 13px; margin-bottom: 16px; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 16px 0 8px; }
  @media print { .cards { grid-template-columns: repeat(3, 1fr); } body { padding: 20px; } }
  .card { border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; }
  .card-num { font-size: 26px; font-weight: 700; }
  .card-label { color: var(--muted); font-size: 13px; margin-top: 2px; }
  .card-sub { color: var(--muted); font-size: 11px; margin-top: 4px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; text-transform: capitalize; font-weight: 600; }
  table.data { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  table.data th { text-align: left; padding: 8px; border-bottom: 1px solid var(--border); font-weight: 600; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  table.data td { padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; background: #f1f5f9; padding: 1px 4px; border-radius: 3px; word-break: break-word; }
  footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid var(--border); color: var(--muted); font-size: 11px; }
</style>
</head>
<body>
  <h1>FlowAI Test Report</h1>
  <div class="header-meta">
    <span><strong>Site:</strong> ${escapeHtml(site?.base_url || "—")}</span>
    <span><strong>Run:</strong> #${run.id}</span>
    <span><strong>Status:</strong> ${escapeHtml(run.status)}</span>
    <span><strong>Started:</strong> ${fmtDate(run.started_at)}</span>
    <span><strong>Duration:</strong> ${fmtDuration(run.started_at, run.finished_at)}</span>
  </div>

  <h2>Summary</h2>
  <div class="cards">${summaryCards(summary)}</div>

  <h2>Changes since previous run</h2>
  ${changesSection(changes)}

  <h2>Open bugs (prioritized)</h2>
  ${bugsSection(bugs)}

  <h2>Detailed results</h2>
  ${resultsSection(results)}

  <footer>Generated by FlowAI on ${fmtDate(generatedAt)}</footer>
</body>
</html>`;
}

/* -------------------------- PDF render -------------------------- */

export async function renderRunReportPdf(html) {
  let browser = null;
  try {
    browser = await launchBrowser({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "20mm", bottom: "20mm", left: "15mm", right: "15mm" },
    });
    return pdf;
  } finally {
    if (browser) try { await browser.close(); } catch {}
  }
}

/* -------------------------- CSV render -------------------------- */

function csvCell(v) {
  if (v == null) return "";
  let s = typeof v === "string" ? v : JSON.stringify(v);
  if (s.includes('"') || s.includes(",") || s.includes("\n")) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function renderRunReportCsv(report) {
  const rows = [];
  rows.push(["section", "kind", "status", "label", "url", "reason", "detail"].map(csvCell).join(","));
  for (const r of report.results) {
    rows.push(
      [
        "result",
        r.entities?.kind,
        r.status,
        r.entities?.label || "",
        r.entities?.url || "",
        r.reason || "",
        JSON.stringify(r.snapshot || {}),
      ]
        .map(csvCell)
        .join(",")
    );
  }
  for (const c of report.changes) {
    rows.push(
      [
        "change",
        c.entities?.kind,
        c.change_type,
        c.entities?.label || "",
        c.entities?.url || "",
        "",
        JSON.stringify(c.detail || {}),
      ]
        .map(csvCell)
        .join(",")
    );
  }
  for (const b of report.bugs) {
    rows.push(
      [
        "bug",
        b.kind,
        b.status,
        b.title,
        b.url || "",
        b.severity,
        JSON.stringify({ score: b.priority_score, occurrences: b.occurrences }),
      ]
        .map(csvCell)
        .join(",")
    );
  }
  return rows.join("\n");
}
