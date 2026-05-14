import { getDb } from "../db.js";

/**
 * Load stored credentials for a site. Returns { email, password, name } or {} if none.
 */
export async function loadSiteCredentials(siteId) {
  const db = getDb();
  const { data, error } = await db
    .from("sites")
    .select("credentials")
    .eq("id", siteId)
    .single();
  if (error) return {};
  return data?.credentials || {};
}

/**
 * Persist credentials for a site. Merges with existing.
 */
export async function saveSiteCredentials(siteId, creds) {
  const db = getDb();
  const existing = await loadSiteCredentials(siteId);
  const merged = { ...existing, ...creds };
  await db.from("sites").update({ credentials: merged }).eq("id", siteId);
  return merged;
}

/**
 * Walk a step list and substitute credential placeholders into `value` fields,
 * keyed off the step's strategy name (e.g. strategy="loginEmail" → value=user.email).
 *
 * This lets auth templates use real user-provided credentials when available
 * while still falling back to the random test data baked into the template.
 */
export function applyCredentialsToSteps(steps, creds) {
  if (!steps || !creds || typeof creds !== "object") return steps;
  const hasReal = creds.email || creds.password || creds.name;
  if (!hasReal) return steps;

  return steps.map((s) => {
    if (s.type !== "fill" && s.type !== "fillStrategy") return s;
    const strategy = (s.strategy || "").toLowerCase();
    let value = s.value;
    if (creds.email && /email/.test(strategy)) value = creds.email;
    else if (creds.password && /password/.test(strategy)) value = creds.password;
    else if (creds.name && /name/.test(strategy)) value = creds.name;
    return value !== s.value ? { ...s, value } : s;
  });
}

/**
 * Pluck the test credentials *baked into* a signup workflow's fill steps.
 * Used after a successful signup so a later login workflow can authenticate
 * with the same email/password.
 */
export function extractCredsFromSteps(steps) {
  const out = {};
  for (const s of steps || []) {
    if (s.type !== "fill" && s.type !== "fillStrategy") continue;
    const strategy = (s.strategy || "").toLowerCase();
    if (/email/.test(strategy) && !out.email) out.email = s.value;
    if (/password/.test(strategy) && !out.password) out.password = s.value;
    if (/name/.test(strategy) && !out.name) out.name = s.value;
  }
  return out;
}
