import { GoogleGenerativeAI } from "@google/generative-ai";

/**
 * Multi-key Gemini client.
 *
 * GOOGLE_API_KEY (or GEMINI_API_KEY) can be a single key OR a comma-separated
 * list of keys. We round-robin across keys, and on 429 (quota) failures we
 * automatically try the next key. With 5 free-tier keys this gives ~100 RPD
 * for gemini-2.5-flash instead of 20.
 */

const rawKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || "";
const apiKeys = rawKey
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const modelName = process.env.GEMINI_MODEL || "gemini-2.5-flash";

let keyIndex = 0;
const clients = new Map();
// Keys that returned a permanent 403 (project denied / billing flagged) are
// disabled for the rest of the session — retrying them is pure waste.
const disabledKeys = new Set();

function getClientFor(key) {
  if (!clients.has(key)) clients.set(key, new GoogleGenerativeAI(key));
  return clients.get(key);
}

function nextKey() {
  if (apiKeys.length === 0) return null;
  // Try up to apiKeys.length slots forward, skipping disabled ones.
  for (let i = 0; i < apiKeys.length; i++) {
    const key = apiKeys[keyIndex];
    keyIndex = (keyIndex + 1) % apiKeys.length;
    if (!disabledKeys.has(key)) return key;
  }
  return null;
}

function isQuotaError(err) {
  const msg = (err?.message || "").toLowerCase();
  return msg.includes("429") || msg.includes("quota") || msg.includes("rate limit");
}

function isPermanentError(err) {
  // 403 = key revoked / project denied / billing flag. Not recoverable in-session.
  const msg = (err?.message || "").toLowerCase();
  return msg.includes("403") || msg.includes("denied") || msg.includes("permission_denied");
}

export async function callGemini(prompt, data = null) {
  if (apiKeys.length === 0) {
    throw new Error("GOOGLE_API_KEY is not set in backend/.env");
  }

  let fullPrompt = prompt;
  if (data) {
    let serialized = "";
    try { serialized = JSON.stringify(data); }
    catch { serialized = String(data); }
    if (serialized.length > 200000) serialized = serialized.slice(0, 200000);
    fullPrompt = `${prompt}\n\nContext:\n${serialized}`;
  }

  // Try up to apiKeys.length keys, falling back on quota and permanent errors.
  let lastErr = null;
  for (let attempt = 0; attempt < apiKeys.length; attempt++) {
    const key = nextKey();
    if (!key) break; // all keys disabled or quota'd
    const client = getClientFor(key);
    try {
      const model = client.getGenerativeModel({
        model: modelName,
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 8192,
          responseMimeType: "application/json",
        },
      });
      const result = await model.generateContent(fullPrompt);
      const text = result?.response?.text?.();
      if (!text || typeof text !== "string" || text.trim().length === 0) {
        throw new Error("Gemini returned an empty response");
      }
      if (attempt > 0) {
        console.log(`[Gemini] Recovered after ${attempt} fallback(s)`);
      }
      return text;
    } catch (err) {
      lastErr = err;
      if (isPermanentError(err)) {
        console.log(`[Gemini] Key ${attempt + 1}/${apiKeys.length} returned 403 (project denied) — disabling for this session`);
        disabledKeys.add(key);
        continue;
      }
      if (isQuotaError(err)) {
        console.log(`[Gemini] Key ${attempt + 1}/${apiKeys.length} hit quota, trying next key...`);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("All Gemini keys exhausted");
}
