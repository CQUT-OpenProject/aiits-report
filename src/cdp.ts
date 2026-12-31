import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MemoryCookieJar } from "@cqut-openproject/cas-sdk";
import { DEFAULT_UA } from "./aiits";
import { COOKIE_FILE, hydrateCookieJar, isMatchingDomain, saveJsonSecret } from "./cookies";
import type { CookieStoreFile, StoredCookie } from "./types";

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
}

interface CdpResponse<T = unknown> {
  id: number;
  result?: T;
  error?: { code: number; message: string };
}

export function findBrowserExecutable(customPath?: string): string | null {
  if (customPath && customPath.trim() && existsSync(customPath.trim())) {
    return customPath.trim();
  }

  const platform = process.platform;
  const candidates: string[] = [];

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      path.join(
        os.homedir(),
        "Applications",
        "Google Chrome.app",
        "Contents",
        "MacOS",
        "Google Chrome",
      ),
    );
  } else if (platform === "win32") {
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData
        ? [path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")]
        : []),
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium",
    );
  }

  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

async function waitForDevToolsWs(proc: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let stderrBuf = "";

    const cleanup = () => {
      clearTimeout(timer);
      proc.stderr?.off("data", onData);
      proc.off("exit", onExit);
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`等待浏览器 DevTools 端口超时 (${timeoutMs}ms)`));
      }
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m?.[1] && !settled) {
        settled = true;
        cleanup();
        resolve(m[1]);
      }
    };

    const onExit = (code: number | null) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`浏览器提前退出 (code=${code}): ${stderrBuf.slice(-300)}`));
      }
    };

    proc.stderr?.on("data", onData);
    proc.once("exit", onExit);
  });
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let msg: CdpResponse;
      try {
        msg = JSON.parse(raw) as CdpResponse;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
    ws.addEventListener("close", () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error("CDP WebSocket 已关闭"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("连接 CDP WebSocket 超时"));
      }, timeoutMs);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(new CdpClient(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("无法连接到浏览器 CDP WebSocket"));
        },
        { once: true },
      );
    });
  }

  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<T> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP 命令 ${method} 超时 (${timeoutMs}ms)`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v: unknown) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    proc.once("exit", onExit);
  });
}

export interface BootstrapCookiesResult {
  browserPath: string;
  cookieNames: string[];
  cookieJar: MemoryCookieJar;
  savedPath: string;
}

/**
 * Launch system Chrome / Edge / Chromium in headless mode via native CDP (zero Python/Playwright)
 * to legitimately complete the initial AIITS WAF JS challenge and save aiits.cqut.edu.cn cookies.
 * Never submits credentials and never logs raw cookie values.
 */
export async function bootstrapWafCookies(
  rootDir: string,
  baseUrl: string,
  customBrowserPath?: string,
  timeoutMs = 20_000,
): Promise<BootstrapCookiesResult> {
  const browserPath = findBrowserExecutable(customBrowserPath);
  if (!browserPath) {
    throw new Error(
      "未找到系统 Chrome / Edge / Chromium 浏览器。请安装任意 Chromium 内核浏览器，或在 .env 中设置 AIITS_BROWSER_PATH / AIITS_COOKIE。",
    );
  }

  const targetHost = new URL(baseUrl).hostname;
  const targetUrl = `${baseUrl.replace(/\/+$/, "")}/h5`;
  const tempProfile = mkdtempSync(path.join(os.tmpdir(), "oneclick-aiits-cdp-"));

  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${tempProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
    `--user-agent=${DEFAULT_UA}`,
    "--window-size=390,844",
    "--lang=zh-CN",
    "about:blank",
  ];

  // Linux CI / container runners (e.g., Ubuntu 24.04 AppArmor) often restrict user namespaces for Chrome's sandbox
  if (process.platform === "linux" && (process.env.CI || process.getuid?.() === 0)) {
    args.splice(args.length - 1, 0, "--no-sandbox", "--disable-setuid-sandbox");
  }

  // Some headless-shell builds don't accept --headless=new
  if (path.basename(browserPath).includes("headless-shell")) {
    args[0] = "--headless";
  }

  const proc = spawn(browserPath, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let cdp: CdpClient | null = null;
  try {
    const browserWsUrl = await waitForDevToolsWs(proc, 12_000);
    cdp = await CdpClient.connect(browserWsUrl);

    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url: targetUrl }, sessionId);

    const startedAt = Date.now();
    let aiitsCookies: CdpCookie[] = [];

    while (Date.now() - startedAt < timeoutMs) {
      await sleep(800);

      let currentUrl = "";
      try {
        const evalRes = await cdp.send<{ result?: { value?: string } }>(
          "Runtime.evaluate",
          { expression: "location.href", returnByValue: true },
          sessionId,
        );
        currentUrl = evalRes.result?.value ?? "";
      } catch {
        // page may be navigating
      }

      const { cookies } = await cdp.send<{ cookies: CdpCookie[] }>(
        "Storage.getCookies",
        {},
        sessionId,
      );
      aiitsCookies = cookies.filter((c) => isMatchingDomain(c.domain, targetHost));

      // The WAF challenge settles once it redirects to UIS login or renders the H5 SPA (both cookies present)
      if (currentUrl.includes("uis.cqut.edu.cn") && aiitsCookies.length > 0) {
        break;
      }
      if (
        currentUrl.includes(targetHost) &&
        !currentUrl.endsWith("about:blank") &&
        aiitsCookies.length >= 2 &&
        Date.now() - startedAt >= 3_500
      ) {
        break;
      }
    }

    if (aiitsCookies.length === 0) {
      throw new Error(`未在 ${timeoutMs}ms 内获取到 ${targetHost} 的 WAF Cookie`);
    }

    const stored: StoredCookie[] = aiitsCookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: typeof c.expires === "number" ? c.expires : -1,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
    }));

    const payload: CookieStoreFile = {
      savedAt: new Date().toISOString(),
      baseUrl: baseUrl.replace(/\/+$/, ""),
      source: `cdp:${path.basename(browserPath)}`,
      cookies: stored,
    };
    const savedPath = saveJsonSecret(rootDir, COOKIE_FILE, payload);
    const cookieJar = hydrateCookieJar(payload.baseUrl, stored);

    return {
      browserPath,
      cookieNames: stored.map((c) => c.name),
      cookieJar,
      savedPath,
    };
  } finally {
    try {
      await cdp?.send("Browser.close", {}, undefined, 1_500).catch(() => {});
    } catch {
      // ignore
    }
    cdp?.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      const exited = await waitForExit(proc, 1_000);
      if (!exited && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        await waitForExit(proc, 500);
      }
    }
    try {
      rmSync(tempProfile, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
