import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "./types";

/**
 * Determine the runtime root directory holding .env / .cookies.json / .session.json.
 * Supports running from source (`vpx src/cli.ts`), bundled JS (`dist/oneclick-aiits.mjs`),
 * Node SEA executables (`vp pack --exe`), and compiled Bun binaries.
 */
export function resolveRootDir(): string {
  const cwd = process.cwd();
  const hasConfig = (dir: string) =>
    existsSync(path.join(dir, ".env")) ||
    existsSync(path.join(dir, ".env.local")) ||
    existsSync(path.join(dir, ".cookies.json")) ||
    existsSync(path.join(dir, ".session.json"));

  if (hasConfig(cwd)) return cwd;

  const execDir = path.dirname(process.execPath);
  if (hasConfig(execDir)) return execDir;

  const isBunVirtual =
    typeof import.meta.url === "string" &&
    (import.meta.url.includes("/$bunfs/") || import.meta.url.includes("\\$bunfs\\"));

  if (!isBunVirtual && typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    if (path.basename(scriptDir) === "src") {
      return path.resolve(scriptDir, "..");
    }
  }
  return cwd;
}

/**
 * Load key=value pairs from .env / .env.local without overriding existing process.env values.
 * Supports comments (#), optional `export ` prefix, and single/double quoted values.
 */
export function loadEnv(rootDir: string): string[] {
  const loadedFrom: string[] = [];
  for (const filename of [".env", ".env.local"]) {
    const filePath = path.join(rootDir, filename);
    if (!existsSync(filePath)) continue;
    loadedFrom.push(filename);
    const content = readFileSync(filePath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const body = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eqIdx = body.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = body.slice(0, eqIdx).trim();
      let value = body.slice(eqIdx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  }
  return loadedFrom;
}

export function getConfig(rootDir: string): AppConfig {
  const loadedFrom = loadEnv(rootDir);
  const aiitsBaseUrl = (process.env.AIITS_BASE_URL || "https://aiits.cqut.edu.cn").replace(
    /\/+$/,
    "",
  );
  return {
    rootDir,
    loadedFrom,
    account: process.env.cqut_account || process.env.CQUT_ACCOUNT || "",
    password: process.env.cqut_password || process.env.CQUT_PASSWORD || "",
    aiitsBaseUrl,
    uisBaseUrl: (process.env.UIS_BASE_URL || "https://uis.cqut.edu.cn").replace(/\/+$/, ""),
    appCode: process.env.AIITS_APP_CODE || "N7JV32702",
    serviceUrl: process.env.AIITS_SERVICE_URL || `${aiitsBaseUrl}/cas/callback`,
    browserPath: process.env.AIITS_BROWSER_PATH || "",
    cookieHeader: process.env.AIITS_COOKIE || "",
    location: process.env.REPORT_LOCATION || "在寝",
    remark: process.env.REPORT_REMARK || "",
  };
}
