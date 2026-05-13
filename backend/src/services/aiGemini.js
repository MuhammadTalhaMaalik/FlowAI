import { GoogleGenerativeAI } from "@google/generative-ai";

const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
const modelName = process.env.GEMINI_MODEL || "gemini-2.5-pro";

let client = null;

function getClient() {
  if (!apiKey) {
    throw new Error("GOOGLE_API_KEY is not set in backend/.env");
  }
  if (!client) {
    client = new GoogleGenerativeAI(apiKey);
  }
  return client;
}

/**
 * Drop-in replacement for callGroq(prompt, data).
 * Sends `prompt` (and an optional JSON-serialized `data` context block) to Gemini
 * and returns the raw text response.
 */
export async function callGemini(prompt, data = null) {
  const model = getClient().getGenerativeModel({
    model: modelName,
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 8192,
      responseMimeType: "application/json",
    },
  });

  let fullPrompt = prompt;
  if (data) {
    let serialized = "";
    try {
      serialized = JSON.stringify(data);
    } catch {
      serialized = String(data);
    }
    if (serialized.length > 200000) serialized = serialized.slice(0, 200000);
    fullPrompt = `${prompt}\n\nContext:\n${serialized}`;
  }

  const result = await model.generateContent(fullPrompt);
  const text = result?.response?.text?.();
  if (!text || typeof text !== "string" || text.trim().length === 0) {
    throw new Error("Gemini returned an empty response");
  }
  return text;
}
