import path from "node:path";
import { createCasClient, type CasError, type MemoryCookieJar } from "@cqut-openproject/cas-sdk";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  evaluateSmartSkip,
  exchangeTicketForToken,
  fetchCalendarDatesByMonth,
  fetchEngineMode,
  fetchEventTypes,
  fetchMe,
  fetchTrajectory,
  getCstNowParts,
  inspectJwtMeta,
  probeCasConfig,
  submitSelfDeclare,
} from "./aiits";
import { bootstrapWafCookies } from "./cdp";
import { SESSION_FILE, loadAiitsCookies, loadSession, saveJsonSecret } from "./cookies";
import { getConfig, resolveRootDir } from "./env";
import {
  LOCATION_ENUM,
  type AppConfig,
  type CalendarDateItem,
  type EngineModeData,
  type EventTypeItem,
  type JwtMeta,
  type LocationStatusCode,
  type StudentProfile,
  type TrajectoryItem,
} from "./types";

const VALID_LOCATIONS = new Set<string>(Object.values(LOCATION_ENUM));
const LOCATION_LABEL_TO_CODE = new Map<string, LocationStatusCode>(
  Object.entries(LOCATION_ENUM).map(([code, label]) => [label, Number(code) as LocationStatusCode]),
);

interface CliArgs {
  probe: boolean;
  bootstrapCookies: boolean;
  noAutoBootstrap: boolean;
  loginOnly: boolean;
  dryRun: boolean;
  smart: boolean;
  minGapHours: number | null;
  invalidMinGapHours: string | null;
  reuseSession: boolean;
  json: boolean;
  location: string | null;
  remark: string | null;
  help: boolean;
}

function parseMinGapHours(raw: string): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 168) return null;
  return n;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    probe: false,
    bootstrapCookies: false,
    noAutoBootstrap: false,
    loginOnly: false,
    dryRun: false,
    smart: false,
    minGapHours: null,
    invalidMinGapHours: null,
    reuseSession: false,
    json: false,
    location: null,
    remark: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--probe") args.probe = true;
    else if (a === "--bootstrap-cookies") args.bootstrapCookies = true;
    else if (a === "--no-auto-bootstrap") args.noAutoBootstrap = true;
    else if (a === "--login-only") args.loginOnly = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--smart") args.smart = true;
    else if (a === "--reuse-session") args.reuseSession = true;
    else if (a === "--json") args.json = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--min-gap-hours" && i + 1 < argv.length) {
      const raw = argv[++i] ?? "";
      const parsed = parseMinGapHours(raw);
      if (parsed === null) args.invalidMinGapHours = raw;
      else args.minGapHours = parsed;
    } else if (a.startsWith("--min-gap-hours=")) {
      const raw = a.slice("--min-gap-hours=".length);
      const parsed = parseMinGapHours(raw);
      if (parsed === null) args.invalidMinGapHours = raw;
      else args.minGapHours = parsed;
    } else if (a === "--location" && i + 1 < argv.length) args.location = argv[++i] ?? null;
    else if (a.startsWith("--location=")) args.location = a.slice("--location=".length);
    else if (a === "--remark" && i + 1 < argv.length) args.remark = argv[++i] ?? null;
    else if (a.startsWith("--remark=")) args.remark = a.slice("--remark=".length);
    else if (!a.startsWith("-") && args.location === null) args.location = a;
    else if (!a.startsWith("-") && args.remark === null) args.remark = a;
  }
  return args;
}

function printHelp(): void {
  console.log(`用法: oneclick-aiits [选项] [离校|在校不在寝|在寝] [补充说明]

报备与登录:
  --location <值>        离校 | 在校不在寝 | 在寝（默认取 .env 的 REPORT_LOCATION 或 在寝）
  --remark <文本>        可选补充说明
  --dry-run              走通登录、状态查询与轨迹校验流程，但不提交 self-declare
  --smart                智能跳过：节假日/寒暑假或距上次轨迹未临近超时阈值时跳过报备
  --min-gap-hours <H>    覆盖 --smart 的触发间隔小时数（默认: 轨迹黑洞阈值 - 6h，即 18h）
  --login-only           仅验证 CAS-SDK 登录与 JWT 兑换
  --reuse-session        优先复用 .session.json 中未过期的 JWT（跳过 /cas/config 预检）

WAF Cookie 与输出:
  --probe                无凭据探测 AIITS /cas/config 与 WAF 状态
  --bootstrap-cookies    调用系统 Chrome/Edge (CDP 无头模式) 刷新 WAF Cookie 到 .cookies.json
  --no-auto-bootstrap    触发 WAF 挑战时不自动拉起浏览器刷新 Cookie
  --json                 以 JSON 格式输出（便于 cron / launchd / Agent 解析）
  -h, --help             显示帮助

说明:
  - 零 Python / 零 Playwright 依赖，仅在需要刷新 WAF Cookie 时调用系统 Chrome/Edge/Chromium。
  - 所有凭据、Cookie、JWT 原文均不会打印到输出中；敏感文件以 0600 权限写入。`);
}

function locationLabel(code: number | undefined): string {
  if (code === undefined || code === null) return "未知";
  return LOCATION_ENUM[code as keyof typeof LOCATION_ENUM] ?? String(code);
}

function formatTrajectoryLine(item: TrajectoryItem): string {
  const ts = item.sortKey ?? `${item.date} ${item.time}`.trim();
  const codeTag = item.action_code !== undefined ? `[${item.action_code}]` : "";
  const supp = item.supplementary_info ? ` — ${item.supplementary_info}` : "";
  const extraBits: string[] = [];
  if (item.extended_info?.source) extraBits.push(`来源:${item.extended_info.source}`);
  if (item.device_id?.startsWith("SELF-")) extraBits.push(`id=${item.device_id}`);
  const extraStr = extraBits.length ? ` (${extraBits.join(", ")})` : "";
  return `${ts} ${codeTag} ${item.action}${supp}${extraStr}`;
}

function logInfo(jsonMode: boolean, msg: string): void {
  if (!jsonMode) console.log(msg);
}

function logError(jsonMode: boolean, msg: string): void {
  if (!jsonMode) console.error(msg);
}

function describeCasError(err: CasError): string {
  const ctxParts: string[] = [];
  if (err.step) ctxParts.push(`step=${err.step}`);
  if (err.status !== undefined) ctxParts.push(`status=${err.status}`);
  const ctx = ctxParts.length ? ` (${ctxParts.join(", ")})` : "";

  switch (err.kind) {
    case "AUTH_FAILED":
      return `CAS 登录失败：账号或密码被拒绝${ctx}`;
    case "CAPTCHA_REQUIRED":
      return `CAS 登录失败：UIS 要求验证码${ctx}`;
    case "TIMEOUT":
      return `CAS 登录超时${ctx}`;
    case "ABORTED":
      return `CAS 登录已取消${ctx}`;
    case "NETWORK_ERROR":
      return `CAS 网络错误：${err.message}${ctx}`;
    case "UPSTREAM_ERROR":
      return `UIS 服务暂不可用${ctx}`;
    case "PROTOCOL_ERROR":
      return `CAS 协议响应异常：${err.message}${ctx}`;
    case "VALIDATION_FAILED":
      return `CAS 票据校验失败：${err.message}${ctx}`;
    case "CONFIGURATION_ERROR":
      return `CAS 客户端配置无效：${err.message}`;
    case "CRYPTO_ERROR":
      return `CAS 加密失败：${err.message}`;
    default: {
      const kind: never = err.kind;
      return `CAS 登录失败 [${String(kind)}]: ${err.message}${ctx}`;
    }
  }
}

async function refreshWafCookieJar(
  cfg: AppConfig,
  currentJar: MemoryCookieJar,
  args: CliArgs,
): Promise<MemoryCookieJar> {
  logInfo(args.json, "→ 检测到 WAF 动态挑战，正在调用系统浏览器 (CDP 无头模式) 刷新 Cookie...");
  const boot = await bootstrapWafCookies(cfg.rootDir, cfg.aiitsBaseUrl, cfg.browserPath);
  currentJar.clear();
  logInfo(
    args.json,
    `✓ 已刷新 ${boot.cookieNames.length} 个 Cookie (${boot.cookieNames.join(", ")}) [${path.basename(boot.browserPath)}]`,
  );
  return boot.cookieJar;
}

async function ensureAiitsReachable(
  cfg: AppConfig,
  cookieJar: MemoryCookieJar,
  args: CliArgs,
): Promise<
  | { ok: true; jar: MemoryCookieJar; data: Record<string, unknown> | null; refreshed: boolean }
  | { ok: false; error: string }
> {
  let probe = await probeCasConfig(cfg.aiitsBaseUrl, cookieJar);
  if (!probe.wafBlocked) {
    return { ok: true, jar: cookieJar, data: probe.data, refreshed: false };
  }

  if (args.noAutoBootstrap) {
    return {
      ok: false,
      error:
        "AIITS 返回 WAF 动态挑战（已禁用自动刷新）。请运行 --bootstrap-cookies 或提供 AIITS_COOKIE。",
    };
  }

  const freshJar = await refreshWafCookieJar(cfg, cookieJar, args);
  probe = await probeCasConfig(cfg.aiitsBaseUrl, freshJar);
  if (probe.wafBlocked) {
    return { ok: false, error: "刷新 WAF Cookie 后仍触发动态挑战，请稍后重试或检查网络。" };
  }
  return { ok: true, jar: freshJar, data: probe.data, refreshed: true };
}

async function acquireJwt(
  cfg: AppConfig,
  cookieJar: MemoryCookieJar,
  args: CliArgs,
  allowWafRetry = true,
): Promise<
  | { ok: true; jar: MemoryCookieJar; token: string; meta: JwtMeta | null; reused: false }
  | { ok: false; jar: MemoryCookieJar; error: string }
> {
  if (!cfg.account || !cfg.password) {
    return {
      ok: false,
      jar: cookieJar,
      error: "缺少凭据：请在 .env 中填写 cqut_account 与 cqut_password",
    };
  }

  const casClient = createCasClient({
    uisBaseUrl: cfg.uisBaseUrl,
    applicationCode: cfg.appCode,
  });

  logInfo(args.json, `→ CAS-SDK 登录中 (appCode=${cfg.appCode})...`);
  const loginRes = await casClient.safeLogin({
    account: cfg.account,
    password: cfg.password,
    serviceUrl: cfg.serviceUrl,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  });

  if (!loginRes.ok) {
    return { ok: false, jar: cookieJar, error: describeCasError(loginRes.error) };
  }

  let ticket: string;
  try {
    ticket = loginRes.data.ticket;
    logInfo(
      args.json,
      `✓ CAS-SDK 获取 Service Ticket 成功（长度=${ticket.length}，前缀=${ticket.slice(0, 3)}）`,
    );
  } finally {
    loginRes.data.dispose();
  }

  logInfo(args.json, "→ 兑换 AIITS 业务 JWT (/cas/callback)...");
  const ex = await exchangeTicketForToken(cfg.serviceUrl, ticket, cookieJar);
  if (!args.json) {
    for (const hop of ex.hops) {
      const parts = [`HTTP ${hop.status} ${hop.path}`];
      if (hop.redirectPath) parts.push(`-> ${hop.redirectPath}`);
      if (hop.hasTokenInRedirect) parts.push("[含 token]");
      if (hop.hasCasError) parts.push(`[cas_error=${hop.casErrorCode ?? "present"}]`);
      if (hop.wafBlocked) parts.push("[WAF 挑战]");
      if (hop.setCookieNames.length) parts.push(`Set-Cookie(${hop.setCookieNames.join(",")})`);
      console.log(`  · ${parts.join(" ")}`);
    }
  }

  if (!ex.ok) {
    if (ex.wafBlocked && allowWafRetry && !args.noAutoBootstrap) {
      const freshJar = await refreshWafCookieJar(cfg, cookieJar, args);
      return acquireJwt(cfg, freshJar, args, false);
    }
    return {
      ok: false,
      jar: cookieJar,
      error: `兑换 JWT 失败 (${ex.reason}): ${ex.message}`,
    };
  }

  const meta = inspectJwtMeta(ex.token);
  saveJsonSecret(cfg.rootDir, SESSION_FILE, {
    savedAt: new Date().toISOString(),
    token: ex.token,
    meta,
  });
  logInfo(
    args.json,
    `✓ 获取 AIITS JWT 成功（已隐藏原文，有效期=${meta?.totalLifetimeHours ?? "?"}h，剩余=${meta?.ttlHours ?? "?"}h，已写入 ${SESSION_FILE}）`,
  );
  return { ok: true, jar: cookieJar, token: ex.token, meta, reused: false };
}

function outputJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  const rootDir = resolveRootDir();
  const cfg = getConfig(rootDir);
  const location = args.location ?? cfg.location;
  const remark = args.remark ?? cfg.remark;

  if (args.bootstrapCookies) {
    try {
      const boot = await bootstrapWafCookies(cfg.rootDir, cfg.aiitsBaseUrl, cfg.browserPath);
      if (args.json) {
        outputJson({
          ok: true,
          browser: path.basename(boot.browserPath),
          cookieNames: boot.cookieNames,
          savedPath: boot.savedPath,
        });
      } else {
        console.log(
          `✓ 已保存 ${boot.cookieNames.length} 个 Cookie (${boot.cookieNames.join(", ")}) -> ${boot.savedPath} [${path.basename(boot.browserPath)}]`,
        );
      }
      return 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (args.json) outputJson({ ok: false, error: msg });
      else console.error(`✗ 刷新 WAF Cookie 失败: ${msg}`);
      return 1;
    }
  }

  const cookieState = loadAiitsCookies(cfg.rootDir, cfg.aiitsBaseUrl, cfg.cookieHeader);
  let cookieJar = cookieState.jar;

  if (args.probe) {
    const probe = await probeCasConfig(cfg.aiitsBaseUrl, cookieJar);
    const cookieNames = cookieJar.getCookies(cfg.aiitsBaseUrl).map((c) => c.name);
    if (args.json) {
      outputJson({
        ok: !probe.wafBlocked,
        cookieSource: cookieState.source,
        cookieNames,
        status: probe.status,
        wafBlocked: probe.wafBlocked,
        casConfig: probe.data,
      });
    } else {
      console.log(`· AIITS Cookie 来源: ${cookieState.source} (${cookieNames.length} 个)`);
      console.log(
        `· GET /cas/config -> HTTP ${probe.status} (${probe.contentType || "unknown"}) WAF=${probe.wafBlocked}`,
      );
      if (probe.data) console.log(`  body: ${JSON.stringify(probe.data)}`);
      else if (probe.wafBlocked) {
        console.log("  提示: 触发了 WAF 挑战，运行 --bootstrap-cookies 可自动用系统浏览器刷新。");
      }
    }
    return 0;
  }

  if (args.invalidMinGapHours !== null) {
    const msg = `--min-gap-hours 必须是 0~168 之间的数字（收到 "${args.invalidMinGapHours}"）`;
    if (args.json) outputJson({ ok: false, error: msg });
    else console.error(`✗ ${msg}`);
    return 2;
  }

  if (!args.loginOnly && !VALID_LOCATIONS.has(location)) {
    const msg = `位置必须是 离校 / 在校不在寝 / 在寝（收到 "${location}"）`;
    if (args.json) outputJson({ ok: false, error: msg });
    else console.error(`✗ ${msg}`);
    return 2;
  }

  if (cfg.loadedFrom.length) {
    logInfo(args.json, `· 已加载配置: ${cfg.loadedFrom.join(", ")} (目录: ${cfg.rootDir})`);
  }

  let auth: {
    ok: true;
    jar: MemoryCookieJar;
    token: string;
    meta: JwtMeta | null;
    reused: boolean;
  } | null = null;
  let student: StudentProfile | null = null;

  // Shortcut: when --reuse-session has an unexpired JWT, verify directly against /api/h5/me
  // to avoid unnecessary /cas/config WAF pre-checks and browser launches.
  if (args.reuseSession) {
    const cached = loadSession(cfg.rootDir);
    const meta = cached?.token ? inspectJwtMeta(cached.token) : null;
    if (cached?.token && meta?.validFormat && meta.isExpired === false) {
      logInfo(args.json, `→ 尝试直接复用本地 JWT（剩余约 ${meta.ttlHours}h，跳过 /cas/config）...`);
      let meRes = await fetchMe(cfg.aiitsBaseUrl, cookieJar, cached.token);
      if (meRes.wafBlocked) {
        if (args.noAutoBootstrap) {
          const msg =
            "/api/h5/me 返回 WAF 动态挑战（已禁用自动刷新）。请运行 --bootstrap-cookies 或提供 AIITS_COOKIE。";
          if (args.json) outputJson({ ok: false, error: msg });
          else console.error(`✗ ${msg}`);
          return 1;
        }
        cookieJar = await refreshWafCookieJar(cfg, cookieJar, args);
        meRes = await fetchMe(cfg.aiitsBaseUrl, cookieJar, cached.token);
        if (meRes.wafBlocked) {
          const msg = "刷新 WAF Cookie 后 /api/h5/me 仍触发动态挑战，请稍后重试或检查网络。";
          if (args.json) outputJson({ ok: false, error: msg });
          else console.error(`✗ ${msg}`);
          return 1;
        }
      }
      if (meRes.status !== 401 && meRes.json?.data?.student?.id) {
        auth = { ok: true, jar: cookieJar, token: cached.token, meta, reused: true };
        student = meRes.json.data.student;
        logInfo(args.json, "✓ 直接复用本地 JWT 成功（/api/h5/me 已验证）");
      } else {
        logInfo(
          args.json,
          `→ 本地 JWT 已失效 (HTTP ${meRes.status})，回退到 /cas/config 与 CAS 登录...`,
        );
      }
    } else if (cached?.token) {
      logInfo(args.json, "→ 本地 .session.json 中 JWT 已过期或无效，重新登录...");
    }
  }

  if (!auth) {
    const reachable = await ensureAiitsReachable(cfg, cookieJar, args);
    if (!reachable.ok) {
      if (args.json) outputJson({ ok: false, error: reachable.error });
      else console.error(`✗ ${reachable.error}`);
      return 1;
    }
    cookieJar = reachable.jar;
    logInfo(
      args.json,
      `✓ AIITS /cas/config 可直连${reachable.refreshed ? "（已自动刷新 Cookie）" : ""}`,
    );

    const freshAuth = await acquireJwt(cfg, cookieJar, args);
    cookieJar = freshAuth.jar;
    if (!freshAuth.ok) {
      if (args.json) outputJson({ ok: false, error: freshAuth.error });
      else console.error(`✗ ${freshAuth.error}`);
      return 1;
    }
    auth = freshAuth;
  }

  if (args.loginOnly) {
    if (args.json) outputJson({ ok: true, reused: auth.reused, jwtMeta: auth.meta });
    else console.log("完成（仅登录验证，未调用报备接口）");
    return 0;
  }

  if (!student) {
    const meRes = await fetchMe(cfg.aiitsBaseUrl, cookieJar, auth.token);
    if (meRes.wafBlocked) {
      const msg = "/api/h5/me 触发 WAF 挑战，请重试或运行 --bootstrap-cookies";
      if (args.json) outputJson({ ok: false, error: msg });
      else console.error(`✗ ${msg}`);
      return 1;
    }
    const fetchedStudent = meRes.json?.data?.student;
    if (!fetchedStudent?.id) {
      const msg = `获取学生信息失败: HTTP ${meRes.status}`;
      if (args.json) outputJson({ ok: false, error: msg });
      else console.error(`✗ ${msg}`);
      return 1;
    }
    student = fetchedStudent;
  }
  const sid = student.id;
  const expectedCode = LOCATION_LABEL_TO_CODE.get(location);

  let prefetchedLatestTraj: TrajectoryItem | null | undefined;
  let smartDecision: ReturnType<typeof evaluateSmartSkip> | undefined;

  if (args.smart) {
    const cstNow = getCstNowParts();
    const [engineRes, calendarRes, eventsRes, trajRes] = await Promise.all([
      fetchEngineMode(cfg.aiitsBaseUrl, cookieJar, auth.token),
      fetchCalendarDatesByMonth(cfg.aiitsBaseUrl, cookieJar, auth.token, cstNow.year, cstNow.month),
      fetchEventTypes(cfg.aiitsBaseUrl, cookieJar, auth.token),
      fetchTrajectory(cfg.aiitsBaseUrl, cookieJar, auth.token, sid, 7),
    ]);

    if (
      engineRes.wafBlocked ||
      calendarRes.wafBlocked ||
      eventsRes.wafBlocked ||
      trajRes.wafBlocked
    ) {
      const msg = "智能判定接口触发 WAF 挑战，请重试或运行 --bootstrap-cookies";
      if (args.json) outputJson({ ok: false, error: msg });
      else console.error(`✗ ${msg}`);
      return 1;
    }
    if (trajRes.status >= 400) {
      const msg = `智能判定获取近 7 天轨迹失败: HTTP ${trajRes.status}`;
      if (args.json) outputJson({ ok: false, error: msg });
      else console.error(`✗ ${msg}`);
      return 1;
    }

    const warnings: string[] = [];
    let engineMode: EngineModeData | null = null;
    if (engineRes.status < 400 && engineRes.json?.data) {
      engineMode = engineRes.json.data;
    } else {
      warnings.push(`engine-mode 查询失败 (HTTP ${engineRes.status})`);
    }

    let todayCalendar: CalendarDateItem | null = null;
    if (calendarRes.status < 400 && Array.isArray(calendarRes.json?.data)) {
      todayCalendar = calendarRes.json.data.find((d) => d.date === cstNow.dateStr) ?? null;
      if (!todayCalendar) warnings.push(`校历中未找到今日 (${cstNow.dateStr}) 记录`);
    } else {
      warnings.push(`calendar-dates 查询失败 (HTTP ${calendarRes.status})`);
    }

    let eventTypes: EventTypeItem[] | null = null;
    if (eventsRes.status < 400 && Array.isArray(eventsRes.json?.data)) {
      eventTypes = eventsRes.json.data;
    } else {
      warnings.push(`event-types 查询失败 (HTTP ${eventsRes.status})，回退默认 24h`);
    }

    prefetchedLatestTraj = trajRes.sortedTrajectory[0] ?? null;
    smartDecision = evaluateSmartSkip({
      engineMode,
      todayCalendar,
      eventTypes,
      latestTrajectory: prefetchedLatestTraj,
      currentStatus: student.location_status,
      targetLocation: location,
      minGapHoursOverride: args.minGapHours,
      warnings,
    });

    if (!args.json) {
      console.log(
        `· 智能判定: 日期=${smartDecision.todayDate} (${smartDecision.dayTypeLabel ?? "未知"}), 引擎=${smartDecision.engineModeLabel ?? smartDecision.engineMode ?? "未知"}, 距上次轨迹=${smartDecision.hoursSinceLastTrajectory ?? "无"}h`,
      );
      for (const w of smartDecision.warnings) {
        console.warn(`  ! ${w}`);
      }
    }

    if (smartDecision.shouldSkip) {
      if (args.json) {
        outputJson({
          ok: true,
          mode: args.dryRun ? "dry-run" : "report",
          skipped: true,
          studentId: sid,
          reusedSession: auth.reused,
          currentStatus: student.location_status,
          currentLocation: locationLabel(student.location_status),
          targetLocation: location,
          remark: remark || null,
          latestTrajectory: prefetchedLatestTraj,
          smart: smartDecision,
        });
        return 0;
      }
      console.log(`→ 已跳过报备: ${smartDecision.reason}`);
      console.log(args.dryRun ? "完成（dry-run，智能跳过）" : "完成（智能跳过）");
      return 0;
    }

    logInfo(args.json, `→ 需要报备: ${smartDecision.reason}`);
  }

  if (args.dryRun) {
    let latestTraj: TrajectoryItem | null;
    if (prefetchedLatestTraj !== undefined) {
      latestTraj = prefetchedLatestTraj;
    } else {
      const trajRes = await fetchTrajectory(cfg.aiitsBaseUrl, cookieJar, auth.token, sid, 1);
      if (trajRes.wafBlocked || trajRes.status >= 400) {
        const msg = trajRes.wafBlocked
          ? "获取轨迹触发 WAF 挑战，请重试或运行 --bootstrap-cookies"
          : `获取轨迹失败: HTTP ${trajRes.status}`;
        if (args.json) outputJson({ ok: false, error: msg });
        else console.error(`✗ ${msg}`);
        return 1;
      }
      latestTraj = trajRes.sortedTrajectory[0] ?? null;
    }

    if (args.json) {
      outputJson({
        ok: true,
        mode: "dry-run",
        skipped: false,
        studentId: sid,
        reusedSession: auth.reused,
        currentStatus: student.location_status,
        currentLocation: locationLabel(student.location_status),
        targetLocation: location,
        remark: remark || null,
        latestTrajectory: latestTraj,
        ...(smartDecision ? { smart: smartDecision } : {}),
      });
      return 0;
    }

    console.log(
      `✓ 当前位置: ${locationLabel(student.location_status)} (location_status=${student.location_status})`,
    );
    if (latestTraj) {
      console.log(
        `✓ 最新轨迹 (近${prefetchedLatestTraj !== undefined ? 7 : 1}天已排序): ${formatTrajectoryLine(latestTraj)}`,
      );
    }
    console.log(
      `· 将提交: POST /api/students/${sid}/self-declare ${JSON.stringify(remark ? { location, remark } : { location })}`,
    );
    console.log("完成（dry-run，未提交报备）");
    return 0;
  }

  // Submit self-declare
  const beforeStatus = student.location_status;
  logInfo(
    args.json,
    `· 报备前状态: ${locationLabel(beforeStatus)} (location_status=${beforeStatus})`,
  );
  logInfo(
    args.json,
    `→ 提交报备: POST /api/students/${sid}/self-declare ${JSON.stringify(remark ? { location, remark } : { location })}`,
  );

  const submitRes = await submitSelfDeclare(
    cfg.aiitsBaseUrl,
    cookieJar,
    auth.token,
    sid,
    location,
    remark || undefined,
  );

  if (submitRes.wafBlocked) {
    const msg = "self-declare 触发 WAF 挑战，请刷新 Cookie";
    if (args.json) outputJson({ ok: false, error: msg });
    else console.error(`✗ ${msg}`);
    return 1;
  }

  if (submitRes.status >= 400 || !submitRes.json || submitRes.json.code !== 200) {
    const msg = `报备失败: HTTP ${submitRes.status} ${submitRes.text.slice(0, 300)}`;
    if (args.json) outputJson({ ok: false, error: msg, response: submitRes.json });
    else logError(false, `✗ ${msg}`);
    return 1;
  }

  const nls = submitRes.json.data?.new_location_status;
  logInfo(
    args.json,
    `✓ 报备响应成功: ${submitRes.json.message ?? ""} (new_location_status=${nls}, ${locationLabel(nls)})`,
  );

  // Strictly verify using /api/h5/me and sorted latest trajectory (?days=1)
  const [afterMe, afterTraj] = await Promise.all([
    fetchMe(cfg.aiitsBaseUrl, cookieJar, auth.token),
    fetchTrajectory(cfg.aiitsBaseUrl, cookieJar, auth.token, sid, 1),
  ]);
  const afterStatus = afterMe.json?.data?.student?.location_status;
  const latestTraj = afterTraj.sortedTrajectory[0] ?? null;
  const meFetchOk = !afterMe.wafBlocked && afterMe.status < 400;
  const trajFetchOk = !afterTraj.wafBlocked && afterTraj.status < 400;
  const statusVerified =
    meFetchOk &&
    expectedCode !== undefined &&
    afterStatus === expectedCode &&
    (nls === undefined || nls === expectedCode);
  const trajectoryVerified = trajFetchOk && latestTraj?.action_code === 12;

  const verifyError = statusVerified
    ? null
    : !meFetchOk
      ? afterMe.wafBlocked
        ? "校验 /api/h5/me 时触发 WAF 挑战"
        : `校验 /api/h5/me 失败: HTTP ${afterMe.status}`
      : `报备状态校验不一致: 期望 ${expectedCode} (${location})，响应 new_location_status=${nls}，/api/h5/me=${afterStatus}`;

  if (args.json) {
    outputJson({
      ok: statusVerified,
      mode: "report",
      skipped: false,
      studentId: sid,
      location,
      remark: remark || null,
      beforeStatus,
      expectedStatus: expectedCode,
      newStatus: nls,
      verifiedStatus: afterStatus,
      verified: statusVerified,
      trajectoryVerified,
      message: submitRes.json.message ?? null,
      ...(verifyError ? { error: verifyError } : {}),
      latestTrajectory: latestTraj,
      ...(smartDecision ? { smart: smartDecision } : {}),
    });
    return statusVerified ? 0 : 1;
  }

  if (meFetchOk) {
    console.log(
      `${statusVerified ? "✓" : "✗"} 验证 /api/h5/me: location_status=${afterStatus} (${locationLabel(afterStatus)})`,
    );
  } else {
    console.error(`✗ ${verifyError}`);
  }
  if (trajFetchOk && latestTraj) {
    console.log(
      `${trajectoryVerified ? "✓" : "!"} 验证最新轨迹 (近1天已排序): ${formatTrajectoryLine(latestTraj)}`,
    );
    if (!trajectoryVerified) {
      console.warn("  ! 最新一条轨迹不是 action_code=12 本人申报（可能有同步延迟或并发事件）");
    }
  } else if (!trajFetchOk) {
    console.warn(
      `  ! 获取校验轨迹失败: ${afterTraj.wafBlocked ? "触发 WAF 挑战" : `HTTP ${afterTraj.status}`}`,
    );
  }

  if (!statusVerified) {
    if (meFetchOk && verifyError) console.error(`✗ ${verifyError}`);
    return 1;
  }

  console.log("完成");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("未捕获异常:", msg);
    process.exit(1);
  });
