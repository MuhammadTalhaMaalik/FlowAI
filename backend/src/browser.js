import fs from "fs";
import path from "path";
import os from "os";
import { chromium } from "playwright";

let cachedExecutablePath = null;

function findChromeExe() {
  if (cachedExecutablePath !== null) return cachedExecutablePath;

  const cacheDirs = [
    path.join(os.homedir(), "AppData", "Local", "ms-playwright"),
    process.env.PLAYWRIGHT_BROWSERS_PATH,
  ].filter(Boolean);

  for (const dir of cacheDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir);
      // Prefer headless_shell (smaller, faster) when present
      const shellDir = entries.find((e) => /^chromium_headless_shell-/i.test(e));
      if (shellDir) {
        const exe = path.join(dir, shellDir, "chrome-win", "headless_shell.exe");
        if (fs.existsSync(exe)) {
          cachedExecutablePath = exe;
          return exe;
        }
      }
      // Fall back to full chromium
      const chromiumDir = entries.find((e) => /^chromium-/i.test(e));
      if (chromiumDir) {
        const exe = path.join(dir, chromiumDir, "chrome-win", "chrome.exe");
        if (fs.existsSync(exe)) {
          cachedExecutablePath = exe;
          return exe;
        }
      }
    } catch {}
  }

  cachedExecutablePath = "";
  return "";
}

/**
 * Centralized browser launcher.
 * Tries:
 *   1. Microsoft Edge channel (msedge) — uses system Edge install
 *   2. Bundled Chromium via explicit executablePath — works around missing headless_shell
 *   3. Default Playwright launch — last resort
 */
/**
 * Attach a default dialog handler that auto-accepts native browser dialogs
 * (alert / confirm / prompt / beforeunload). Many forms throw a confirm()
 * before submission; without this the form hangs and tests false-fail.
 */
export function attachDialogHandler(page, tag = "") {
  page.on("dialog", async (dialog) => {
    try {
      const t = dialog.type();
      const msg = (dialog.message() || "").slice(0, 80);
      console.log(`[Dialog${tag ? `:${tag}` : ""}] auto-accept ${t} — "${msg}"`);
      await dialog.accept();
    } catch {}
  });
}

export async function launchBrowser(options = {}) {
  const { headless = true, ...rest } = options;

  try {
    return await chromium.launch({ headless, channel: "msedge", ...rest });
  } catch (edgeErr) {
    // Edge not available, try chromium with explicit path
  }

  const exe = findChromeExe();
  if (exe) {
    try {
      return await chromium.launch({ headless, executablePath: exe, ...rest });
    } catch (pathErr) {
      // explicit path failed, fall through to default
    }
  }

  return await chromium.launch({ headless, ...rest });
}
