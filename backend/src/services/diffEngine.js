import { getDb } from "../db.js";
import { recordChange } from "./runStore.js";

function fieldSet(snapshot) {
  return new Set((snapshot?.fields || []).map((f) => f.description || f.selector || ""));
}

function selectorMap(snapshot) {
  const m = {};
  for (const f of snapshot?.fields || []) {
    const key = f.description || f.selector || "";
    if (key) m[key] = f.selector || "";
  }
  return m;
}

function diffSnapshots(prev, curr, kind) {
  const diffs = [];

  // Form-style field-level diffs (also harmlessly returns [] for kinds without fields)
  const prevFields = fieldSet(prev);
  const currFields = fieldSet(curr);
  const added = [...currFields].filter((x) => !prevFields.has(x));
  const removed = [...prevFields].filter((x) => !currFields.has(x));
  if (added.length) diffs.push({ type: "fields_added", detail: { fields: added } });
  if (removed.length) diffs.push({ type: "fields_removed", detail: { fields: removed } });

  const prevSels = selectorMap(prev);
  const currSels = selectorMap(curr);
  const selectorChanges = [];
  for (const k of Object.keys(currSels)) {
    if (prevSels[k] && prevSels[k] !== currSels[k]) {
      selectorChanges.push({ field: k, before: prevSels[k], after: currSels[k] });
    }
  }
  if (selectorChanges.length) {
    diffs.push({ type: "selector_changed", detail: { changes: selectorChanges } });
  }

  if (prev?.submitSelector && curr?.submitSelector && prev.submitSelector !== curr.submitSelector) {
    diffs.push({
      type: "submit_changed",
      detail: { before: prev.submitSelector, after: curr.submitSelector },
    });
  }

  // Single-selector entities (buttons): selector text/identity drift
  if (kind === "button") {
    if (prev?.selector && curr?.selector && prev.selector !== curr.selector) {
      diffs.push({
        type: "selector_changed",
        detail: { changes: [{ field: prev.label || curr.label || "button", before: prev.selector, after: curr.selector }] },
      });
    }
  }

  // Link entities: status code transitions worth noting even when no pass/fail flip
  if (kind === "link") {
    if (prev?.status && curr?.status && prev.status !== curr.status) {
      diffs.push({
        type: "selector_changed",
        detail: { changes: [{ field: "status_code", before: String(prev.status), after: String(curr.status) }] },
      });
    }
  }

  // Workflow entities: step count drift (could indicate AI re-planned)
  if (kind === "workflow") {
    if (prev?.stepCount && curr?.stepCount && prev.stepCount !== curr.stepCount) {
      diffs.push({
        type: prev.stepCount < curr.stepCount ? "fields_added" : "fields_removed",
        detail: {
          fields: [`steps: ${prev.stepCount} → ${curr.stepCount}`],
        },
      });
    }
  }

  return diffs;
}

export async function computeRunChanges(runId, siteId) {
  const db = getDb();

  // All entities for this site, with their result on this run + previous result
  const { data: currResults, error: e1 } = await db
    .from("entity_results")
    .select("id, entity_id, status, snapshot, entities!inner(id, kind, key, site_id)")
    .eq("run_id", runId)
    .eq("entities.site_id", siteId);
  if (e1) throw e1;

  const changes = [];

  for (const row of currResults || []) {
    const entityId = row.entity_id;

    const { data: prevRows, error: ePrev } = await db
      .from("entity_results")
      .select("id, status, snapshot, run_id")
      .eq("entity_id", entityId)
      .lt("run_id", runId)
      .order("run_id", { ascending: false })
      .limit(1);
    if (ePrev) throw ePrev;
    const prev = prevRows?.[0];

    if (!prev) {
      const c = await recordChange({
        runId,
        entityId,
        currResultId: row.id,
        changeType: "new",
        detail: { status: row.status },
      });
      changes.push(c);
      continue;
    }

    const prevPass = prev.status === "pass";
    const currPass = row.status === "pass";

    if (prevPass && !currPass) {
      const c = await recordChange({
        runId,
        entityId,
        prevResultId: prev.id,
        currResultId: row.id,
        changeType: "regressed",
        detail: { from: prev.status, to: row.status, reason: row.snapshot?.error || null },
      });
      changes.push(c);
    } else if (!prevPass && currPass) {
      const c = await recordChange({
        runId,
        entityId,
        prevResultId: prev.id,
        currResultId: row.id,
        changeType: "fixed",
        detail: { from: prev.status, to: row.status },
      });
      changes.push(c);
    }

    const structural = diffSnapshots(prev.snapshot, row.snapshot, row.entities?.kind);
    for (const s of structural) {
      const c = await recordChange({
        runId,
        entityId,
        prevResultId: prev.id,
        currResultId: row.id,
        changeType: s.type,
        detail: s.detail,
      });
      changes.push(c);
    }
  }

  // Detect 'gone': entities that had a prior result but no result in this run
  const { data: allEntities, error: e2 } = await db
    .from("entities")
    .select("id")
    .eq("site_id", siteId);
  if (e2) throw e2;

  const seenInRun = new Set((currResults || []).map((r) => r.entity_id));
  const goneIds = (allEntities || []).map((e) => e.id).filter((id) => !seenInRun.has(id));

  for (const entityId of goneIds) {
    const { data: prevRows } = await db
      .from("entity_results")
      .select("id, status")
      .eq("entity_id", entityId)
      .lt("run_id", runId)
      .order("run_id", { ascending: false })
      .limit(1);
    const prev = prevRows?.[0];
    if (!prev || prev.status === "missing") continue;

    const c = await recordChange({
      runId,
      entityId,
      prevResultId: prev.id,
      changeType: "gone",
      detail: { lastStatus: prev.status },
    });
    changes.push(c);
  }

  return changes;
}
