import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MemoryCookieJar } from "@cqut-openproject/cas-sdk";
import type { CookieStoreFile, SessionStoreFile, StoredCookie } from "./types";

export const COOKIE_FILE = ".cookies.json";
export const SESSION_FILE = ".session.json";

export function isMatchingDomain(cookieDomain: string, targetHost: string): boolean {
  const domain = cookieDomain.replace(/^\./, "").toLowerCase();
  const host = targetHost.toLowerCase();
  if (!domain || !host) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

export function hydrateCookieJar(baseUrl: string, cookies: StoredCookie[]): MemoryCookieJar {
  const jar = new MemoryCookieJar();
  const targetHost = new URL(baseUrl).hostname.toLowerCase();
  const nowMs = Date.now();

  for (const c of cookies) {
    if (!c || typeof c.name !== "string" || !c.name || typeof c.value !== "string") continue;
    // CDP reports expires in Unix seconds (-1 means session cookie)
    if (typeof c.expires === "number" && c.expires > 0 && c.expires * 1000 <= nowMs) {
      continue;
    }
    const parts = [`${c.name}=${c.value}`];
    const normalizedDomain = (c.domain || "").replace(/^\./, "").toLowerCase();
    if (normalizedDomain && normalizedDomain !== targetHost) {
      parts.push(`Domain=${c.domain}`);
    }
    parts.push(`Path=${c.path || "/"}`);
    if (typeof c.expires === "number" && c.expires > 0) {
      parts.push(`Expires=${new Date(c.expires * 1000).toUTCString()}`);
    }
    if (c.secure) parts.push("Secure");
    if (c.httpOnly) parts.push("HttpOnly");
    jar.setCookie(parts.join("; "), baseUrl);
  }
  return jar;
}

export function parseCookieHeaderIntoJar(header: string, baseUrl: string): MemoryCookieJar {
  const jar = new MemoryCookieJar();
  if (!header) return jar;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const name = trimmed.slice(0, idx).trim();
    if (!name) continue;
    jar.setCookie(trimmed, baseUrl);
  }
  return jar;
}

export function extractSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

export function mergeSetCookies(
  jar: MemoryCookieJar,
  currentUrl: string,
  headers: Headers,
): string[] {
  const setCookies = extractSetCookieHeaders(headers);
  if (setCookies.length === 0) return [];
  jar.setCookies(setCookies, currentUrl);
  const names: string[] = [];
  for (const raw of setCookies) {
    const first = raw.split(";", 1)[0] ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    if (name) names.push(name);
  }
  return names;
}

export interface LoadedCookies {
  source: string;
  jar: MemoryCookieJar;
}

export function loadAiitsCookies(
  rootDir: string,
  baseUrl: string,
  envCookieHeader: string,
): LoadedCookies {
  if (envCookieHeader.trim()) {
    return {
      source: "AIITS_COOKIE",
      jar: parseCookieHeaderIntoJar(envCookieHeader.trim(), baseUrl),
    };
  }
  const filePath = path.join(rootDir, COOKIE_FILE);
  if (existsSync(filePath)) {
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CookieStoreFile>;
      const cookies = Array.isArray(data.cookies) ? data.cookies : [];
      return {
        source: COOKIE_FILE,
        jar: hydrateCookieJar(baseUrl, cookies),
      };
    } catch {
      return { source: "none", jar: new MemoryCookieJar() };
    }
  }
  return { source: "none", jar: new MemoryCookieJar() };
}

export function saveJsonSecret(rootDir: string, filename: string, payload: unknown): string {
  const filePath = path.join(rootDir, filename);
  writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
  return filePath;
}

export function loadSession(rootDir: string): SessionStoreFile | null {
  const filePath = path.join(rootDir, SESSION_FILE);
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as SessionStoreFile;
  } catch {
    return null;
  }
}
