import { getDb } from "../db.js";

/**
 * Bug Prioritization
 *
 * Reads entity_results for a run, derives a bug per failing entity, dedups
 * across runs by (kind, url) signature, scores by severity × impact × frequency,
 * and upserts into the `bugs` table. Also auto-resolves bugs whose entity is
 * now passing in this run.
 *
 * Scoring:
 *   score = severityWeight × impactWeight × min(1 + log10(occurrences), 3)
 *
 * Labels:
 *   score >= 100  → critical
 *   score >=  50  → high
 *   score >=  20  → medium
 *   else          → low
 */

// kind -> status -> severity weight
const SEVERITY_TABLE = {
  form:       { fail: 10, error: 12, missing: 8 },
  workflow:   { fail: 12, error: 14, missing: 10 },
  button:     { fail: 3,  error: 5,  missing: 3 },
  link:       { fail: 6,  error: 6,  missing: 4 },
  perf:       { fail: 5,  error: 4 },
  responsive: { fail: 4,  error: 3 },
};

const TITLE_PREFIX = {
  form: "Form failing",
  workflow: "Workflow failing",
  button: "Button does nothing",
  link: "Broken link",
  perf: "Poor performance",
  responsive: "Responsive layout issue",
};

function impactWeight(url) {
  if (!url) return 5;
  const p = url.toLowerCase();
  if (/\b(checkout|payment|\/pay\b|billing)/.test(p)) return 10;
  if (/\b(cart|basket|signup|sign-up|register|login|signin|sign-in)\b/.test(p)) return 9;
  if (/\b(contact|support|help|feedback)\b/.test(p)) return 7;
  try {
    const u = new URL(url);
    if (u.pathname === "/" || u.pathname === "") return 8;
  } catch {}
  if (/\b(services?|products?|pricing)\b/.test(p)) return 6;
  return 5;
}

function severityLabel(score) {
  if (score >= 100) return "critical";
  if (score >= 50) return "high";
  if (score >= 20) return "medium";
  return "low";
}

function buildSignature(entityId) {
  // One bug per tracked entity. Using entity_id keeps signatures unique even when
  // multiple buttons / links / pages share the same URL, while still tying the
  // same bug across multiple runs (entities are persistent).
  return `entity:${entityId}`;
}

function deriveTitle(kind, label, url) {
  const prefix = TITLE_PREFIX[kind] || "Issue";
  const where = label || url || "";
  return where ? `${prefix}: ${where.slice(0, 80)}` : prefix;
}

const FAILING_STATUSES = new Set(["fail", "error", "missing"]);

export async function scoreRunBugs(runId, siteId) {
  const db = getDb();

  // Pull all entity_results for this run, with parent entity info
  const { data: rows, error } = await db
    .from("entity_results")
    .select("id, run_id, entity_id, status, reason, snapshot, entities(id, kind, key, url, label)")
    .eq("run_id", runId);
  if (error) throw error;

  const newOrUpdated = [];
  const resolved = [];

  // For each result, decide: is this a bug (fail/error) or a fix (pass on an existing open bug)?
  for (const row of rows || []) {
    const entity = row.entities;
    if (!entity) continue;
    const sig = buildSignature(entity.id);

    if (FAILING_STATUSES.has(row.status)) {
      const sevTbl = SEVERITY_TABLE[entity.kind] || {};
      const sevW = sevTbl[row.status] || 5;
      const impW = impactWeight(entity.url);

      // Fetch existing bug to compute new occurrences
      const { data: existing } = await db
        .from("bugs")
        .select("id, occurrences, first_seen_run_id")
        .eq("site_id", siteId)
        .eq("signature", sig)
        .maybeSingle();

      const occurrences = (existing?.occurrences || 0) + 1;
      const freqFactor = Math.min(1 + Math.log10(occurrences), 3);
      const score = Math.round(sevW * impW * freqFactor);
      const severity = severityLabel(score);

      const payload = {
        site_id: siteId,
        signature: sig,
        kind: entity.kind,
        title: deriveTitle(entity.kind, entity.label, entity.url),
        url: entity.url,
        severity,
        severity_weight: sevW,
        impact_weight: impW,
        occurrences,
        priority_score: score,
        status: "open",
        first_seen_run_id: existing?.first_seen_run_id ?? runId,
        last_seen_run_id: runId,
        detail: {
          reason: row.reason || null,
          entityId: entity.id,
          entityKey: entity.key,
          lastSnapshotSummary: summarizeSnapshot(entity.kind, row.snapshot),
        },
      };

      const { data: upRows, error: upErr } = await db
        .from("bugs")
        .upsert(payload, { onConflict: "site_id,signature" })
        .select();
      if (upErr) {
        console.error(`[Bugs] upsert failed for ${sig}:`, upErr.message);
        continue;
      }
      const upserted = upRows?.[0];
      if (!upserted) {
        console.warn(`[Bugs] upsert returned no row for ${sig} (payload kind=${payload.kind}, title=${payload.title})`);
        continue;
      }
      console.log(`[Bugs] upserted bug id=${upserted.id} sig=${sig} severity=${severity} score=${score}`);
      newOrUpdated.push(upserted);
    } else if (row.status === "pass") {
      // Auto-resolve any open bug for this signature
      const { data: openBug } = await db
        .from("bugs")
        .select("id")
        .eq("site_id", siteId)
        .eq("signature", sig)
        .eq("status", "open")
        .maybeSingle();
      if (openBug) {
        const { data: updRows, error: rErr } = await db
          .from("bugs")
          .update({ status: "resolved", last_seen_run_id: runId })
          .eq("id", openBug.id)
          .select();
        if (rErr) {
          console.error(`[Bugs] resolve failed for bug ${openBug.id}:`, rErr.message);
        } else if (updRows?.[0]) {
          console.log(`[Bugs] resolved bug id=${openBug.id} sig=${sig}`);
          resolved.push(updRows[0]);
        }
      }
    }
  }

  console.log(`[Bugs] run ${runId}: ${newOrUpdated.length} open/updated, ${resolved.length} auto-resolved`);
  return { open: newOrUpdated, resolved };
}

function summarizeSnapshot(kind, snap) {
  if (!snap) return null;
  switch (kind) {
    case "form":
      return {
        title: snap.title || null,
        fieldCount: snap.fields?.length || 0,
        analysis: snap.aiAnalysis?.reason || null,
      };
    case "workflow":
      return {
        type: snap.type,
        execStatus: snap.execStatus,
        stepCount: snap.stepCount,
      };
    case "button":
      return {
        label: snap.label,
        selector: snap.selector,
        beforeUrl: snap.beforeUrl,
        afterUrl: snap.afterUrl,
      };
    case "link":
      return {
        status: snap.status,
        statusText: snap.statusText,
      };
    case "perf":
      return {
        overallScore: snap.overallScore,
        worst: (snap.issues || [])[0]?.message || null,
      };
    case "responsive":
      return {
        issueCount: (snap.issues || []).length,
        worst: (snap.issues || [])[0]?.message || null,
      };
    default:
      return null;
  }
}
