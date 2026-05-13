import crypto from "crypto";
import { getDb } from "../db.js";

function sha1(s) {
  return crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
}

function urlPath(u) {
  try {
    return new URL(u).pathname || "/";
  } catch {
    return u;
  }
}

function urlOrigin(u) {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}`;
  } catch {
    return u;
  }
}

export function buildFormKey(url, fieldNames) {
  const sorted = [...(fieldNames || [])]
    .map((n) => (n || "").toLowerCase().trim())
    .filter(Boolean)
    .sort();
  return `form:${urlPath(url)}:${sha1(sorted.join("|"))}`;
}

export function buildLinkKey(href) {
  try {
    const u = new URL(href);
    u.hash = "";
    return `link:${u.toString()}`;
  } catch {
    return `link:${href}`;
  }
}

export function buildWorkflowKey(type, url) {
  return `workflow:${type}:${urlPath(url)}`;
}

export function buildPageKey(url) {
  return `page:${urlPath(url)}`;
}

export function buildButtonKey(url, label, selector) {
  const id = sha1(`${(label || "").toLowerCase()}|${selector || ""}`);
  return `button:${urlPath(url)}:${id}`;
}

export function buildPerfKey(url) {
  return `perf:${urlPath(url)}`;
}

export function buildResponsiveKey(url) {
  return `responsive:${urlPath(url)}`;
}

export async function upsertSite(baseUrl, name = null) {
  const db = getDb();
  const origin = urlOrigin(baseUrl);
  const { data, error } = await db
    .from("sites")
    .upsert({ base_url: origin, name }, { onConflict: "base_url" })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function startRun(siteId, trigger = "manual") {
  const db = getDb();
  const { data, error } = await db
    .from("runs")
    .insert({ site_id: siteId, status: "running", trigger })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function finishRun(runId, summary = {}, status = "completed") {
  const db = getDb();
  const { data, error } = await db
    .from("runs")
    .update({
      finished_at: new Date().toISOString(),
      status,
      summary,
    })
    .eq("id", runId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function upsertEntity({ siteId, kind, key, url, label, runId }) {
  const db = getDb();
  const { data: existing } = await db
    .from("entities")
    .select("id, first_seen_run_id")
    .eq("site_id", siteId)
    .eq("kind", kind)
    .eq("key", key)
    .maybeSingle();

  if (existing) {
    const { data, error } = await db
      .from("entities")
      .update({ last_seen_run_id: runId, url, label })
      .eq("id", existing.id)
      .select()
      .single();
    if (error) throw error;
    return { ...data, isNew: false };
  }

  const { data, error } = await db
    .from("entities")
    .insert({
      site_id: siteId,
      kind,
      key,
      url,
      label,
      first_seen_run_id: runId,
      last_seen_run_id: runId,
    })
    .select()
    .single();
  if (error) throw error;
  return { ...data, isNew: true };
}

export async function recordResult({
  runId,
  entityId,
  status,
  reason = null,
  snapshot = {},
  screenshotPath = null,
  durationMs = null,
}) {
  const db = getDb();
  const { data, error } = await db
    .from("entity_results")
    .upsert(
      {
        run_id: runId,
        entity_id: entityId,
        status,
        reason,
        snapshot,
        screenshot_path: screenshotPath,
        duration_ms: durationMs,
      },
      { onConflict: "run_id,entity_id" }
    )
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function getPreviousResult(entityId, beforeRunId) {
  const db = getDb();
  const { data, error } = await db
    .from("entity_results")
    .select("*")
    .eq("entity_id", entityId)
    .lt("run_id", beforeRunId)
    .order("run_id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function recordChange({
  runId,
  entityId,
  prevResultId = null,
  currResultId = null,
  changeType,
  detail = {},
}) {
  const db = getDb();
  const { data, error } = await db
    .from("changes")
    .insert({
      run_id: runId,
      entity_id: entityId,
      prev_result_id: prevResultId,
      curr_result_id: currResultId,
      change_type: changeType,
      detail,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function listChangesForRun(runId) {
  const db = getDb();
  const { data, error } = await db
    .from("changes")
    .select("*, entities(*)")
    .eq("run_id", runId)
    .order("change_type");
  if (error) throw error;
  return data;
}
