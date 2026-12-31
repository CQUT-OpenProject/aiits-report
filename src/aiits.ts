import type { MemoryCookieJar } from "@cqut-openproject/cas-sdk";
import { mergeSetCookies } from "./cookies";
import {
  DAY_TYPE_MAP,
  type ApiResponse,
  type CalendarDateItem,
  type EngineModeData,
  type EventTypeItem,
  type JwtMeta,
  type SmartSkipDecision,
  type StudentProfile,
  type TrajectoryData,
  type TrajectoryItem,
} from "./types";

export const DEFAULT_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export function isWafChallenge(status: number, contentType: string, bodySample: string): boolean {
  if (status === 202 || status === 412) return true;
  if (
    contentType.includes("text/html") &&
    /S4alvlTfyGjj|nfa52MPlW6Ni|meta content=|window\.\$_ts|acw_sc__v2/i.test(bodySample)
  ) {
    return true;
  }
  return false;
}

function baseHeaders(
  jar: MemoryCookieJar,
  url: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": DEFAULT_UA,
    "Accept-Language": "zh-CN,zh;q=0.9",
    ...extra,
  };
  const cookieHeader = jar.getCookieString(url);
  if (cookieHeader) headers.Cookie = cookieHeader;
  return headers;
}

function extractJwtFromParams(rawSearchOrHash: string): string | null {
  if (!rawSearchOrHash) return null;
  const queryIdx = rawSearchOrHash.indexOf("?");
  const queryStr =
    queryIdx >= 0 ? rawSearchOrHash.slice(queryIdx + 1) : rawSearchOrHash.replace(/^[?#]/, "");
  const params = new URLSearchParams(queryStr);
  const candidate = params.get("token");
  if (candidate && candidate.startsWith("eyJ")) return candidate;
  return null;
}

function sanitizeErrorCode(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().slice(0, 64);
  return /^[A-Za-z0-9_.:-]+$/.test(cleaned) ? cleaned : "present";
}

export function inspectJwtMeta(token: string | null | undefined): JwtMeta | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return { validFormat: false };
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const nowSec = Math.floor(Date.now() / 1000);
    const iat = typeof payload.iat === "number" ? payload.iat : null;
    const exp = typeof payload.exp === "number" ? payload.exp : null;
    const ttlSeconds = exp !== null ? exp - nowSec : null;
    const totalLifetimeSeconds = iat !== null && exp !== null ? exp - iat : null;
    return {
      validFormat: true,
      exp: exp !== null ? new Date(exp * 1000).toISOString() : null,
      isExpired: exp !== null ? exp <= nowSec : null,
      ttlHours: ttlSeconds !== null ? Number((ttlSeconds / 3600).toFixed(2)) : null,
      totalLifetimeHours:
        totalLifetimeSeconds !== null ? Number((totalLifetimeSeconds / 3600).toFixed(2)) : null,
    };
  } catch {
    return { validFormat: false };
  }
}

export interface CasConfigProbe {
  status: number;
  contentType: string;
  wafBlocked: boolean;
  setCookieNames: string[];
  data: Record<string, unknown> | null;
}

export async function probeCasConfig(
  baseUrl: string,
  jar: MemoryCookieJar,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CasConfigProbe> {
  const url = `${baseUrl}/cas/config`;
  const res = await fetch(url, {
    method: "GET",
    headers: baseHeaders(jar, url, { Accept: "application/json,text/plain,*/*" }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const setCookieNames = mergeSetCookies(jar, url, res.headers);
  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();
  const wafBlocked = isWafChallenge(res.status, contentType, text.slice(0, 800));
  let json: Record<string, unknown> | null = null;
  if (!wafBlocked && contentType.includes("application/json")) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return {
    status: res.status,
    contentType,
    wafBlocked,
    setCookieNames,
    data: json,
  };
}

export interface TicketExchangeHop {
  status: number;
  path: string;
  setCookieNames: string[];
  redirectPath: string | null;
  hasTokenInRedirect: boolean;
  hasCasError: boolean;
  casErrorCode: string | null;
  wafBlocked: boolean;
}

export type TicketExchangeResult =
  | { ok: true; token: string; hops: TicketExchangeHop[]; wafBlocked: false }
  | { ok: false; reason: string; message: string; hops: TicketExchangeHop[]; wafBlocked: boolean };

export async function exchangeTicketForToken(
  serviceUrl: string,
  ticket: string,
  jar: MemoryCookieJar,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<TicketExchangeResult> {
  const parsedService = new URL(serviceUrl);
  const origin = parsedService.origin;
  parsedService.searchParams.set("ticket", ticket);
  let currentUrl = parsedService.href;
  const hops: TicketExchangeHop[] = [];
  let token: string | null = null;

  for (let i = 0; i < 6; i++) {
    const res = await fetch(currentUrl, {
      method: "GET",
      headers: baseHeaders(jar, currentUrl, { Accept: "text/html,application/json,*/*" }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const setCookieNames = mergeSetCookies(jar, currentUrl, res.headers);
    const location = res.headers.get("location");
    const contentType = res.headers.get("content-type") || "";
    const authHeader = res.headers.get("authorization");

    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      const candidate = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (candidate.startsWith("eyJ")) token = candidate;
    }

    const hop: TicketExchangeHop = {
      status: res.status,
      path: new URL(currentUrl).pathname,
      setCookieNames,
      redirectPath: null,
      hasTokenInRedirect: false,
      hasCasError: false,
      casErrorCode: null,
      wafBlocked: false,
    };

    if (location) {
      const next = new URL(location, currentUrl);
      hop.redirectPath = next.pathname;
      const qToken = extractJwtFromParams(next.search) ?? extractJwtFromParams(next.hash);
      if (qToken) {
        token = qToken;
        hop.hasTokenInRedirect = true;
      }
      const casError = sanitizeErrorCode(next.searchParams.get("cas_error"));
      if (casError) {
        hop.hasCasError = true;
        hop.casErrorCode = casError;
      }
      hops.push(hop);
      if (token) return { ok: true, token, hops, wafBlocked: false };
      if (hop.hasCasError) {
        return {
          ok: false,
          reason: "cas_error",
          message: `AIITS /cas/callback 拒绝了该 Ticket（cas_error=${casError}）`,
          hops,
          wafBlocked: false,
        };
      }
      if (next.origin !== origin) {
        return {
          ok: false,
          reason: "cross_origin_redirect",
          message: `回调跳转到了其他域名: ${next.origin}`,
          hops,
          wafBlocked: false,
        };
      }
      currentUrl = next.href;
      continue;
    }

    const bodyText = await res.text();
    if (isWafChallenge(res.status, contentType, bodyText.slice(0, 800))) {
      hop.wafBlocked = true;
      hops.push(hop);
      return {
        ok: false,
        reason: "waf_challenge",
        message: "AIITS /cas/callback 触发了 WAF 动态挑战，需要刷新 Cookie",
        hops,
        wafBlocked: true,
      };
    }

    hops.push(hop);
    if (token) {
      return { ok: true, token, hops, wafBlocked: false };
    }
    if (contentType.includes("application/json")) {
      try {
        const j = JSON.parse(bodyText) as { token?: unknown; data?: { token?: unknown } };
        const maybeToken = j?.token ?? j?.data?.token;
        if (typeof maybeToken === "string" && maybeToken.startsWith("eyJ")) {
          return { ok: true, token: maybeToken, hops, wafBlocked: false };
        }
      } catch {
        // ignore
      }
    }
    break;
  }

  return {
    ok: false,
    reason: "token_not_found",
    message: "未在 /cas/callback 重定向或响应中拿到 JWT token",
    hops,
    wafBlocked: false,
  };
}

export async function apiRequest<T = unknown>(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
  method: "GET" | "POST",
  apiPath: string,
  body?: unknown,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<ApiResponse<T>> {
  const url = `${baseUrl}${apiPath}`;
  const extra: Record<string, string> = {
    Accept: "application/json,text/plain,*/*",
    Authorization: `Bearer ${token}`,
  };
  const hasBody = method !== "GET" && body !== undefined;
  if (hasBody) {
    extra["Content-Type"] = "application/json";
  }
  const init: RequestInit = {
    method,
    headers: baseHeaders(jar, url, extra),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (hasBody) {
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  mergeSetCookies(jar, url, res.headers);
  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();
  const wafBlocked = isWafChallenge(res.status, contentType, text.slice(0, 800));
  let json: { code?: number; data?: T; message?: string } | null = null;
  if (!wafBlocked) {
    try {
      json = JSON.parse(text) as { code?: number; data?: T; message?: string };
    } catch {
      json = null;
    }
  }
  return { status: res.status, contentType, wafBlocked, json, text };
}

/**
 * Normalize a trajectory item's timestamp to "YYYY-MM-DD HH:mm:ss".
 * Handles both backend formats:
 * - `?days=1`  -> date: "2026-12-31", time: "13:13:21"
 * - `?days>=7` -> date: "2026-12-31", time: "12-31 13:13:21"
 */
export function buildTrajectorySortKey(item: Pick<TrajectoryItem, "date" | "time">): string {
  const datePart = (item.date || "").trim();
  const rawTime = (item.time || "").trim();
  const hmsMatch = rawTime.match(/(\d{2}:\d{2}:\d{2})$/);
  const timePart = hmsMatch?.[1] ?? rawTime;
  if (datePart && timePart) return `${datePart} ${timePart}`;
  return datePart || rawTime;
}

/**
 * Sort trajectory entries descending (newest FIRST), fixing the bug where
 * aiits-report naively treated raw `trajectory[0]` as the latest entry.
 */
export function sortTrajectoryDesc(items: TrajectoryItem[]): TrajectoryItem[] {
  return items
    .map((item) => ({
      ...item,
      sortKey: buildTrajectorySortKey(item),
    }))
    .sort((a, b) => (b.sortKey ?? "").localeCompare(a.sortKey ?? ""));
}

export async function fetchMe(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
): Promise<
  ApiResponse<{ user_type?: string; student?: StudentProfile | null; teacher?: unknown }>
> {
  return apiRequest(baseUrl, jar, token, "GET", "/api/h5/me");
}

export async function fetchTrajectory(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
  studentId: number,
  days = 7,
): Promise<ApiResponse<TrajectoryData> & { sortedTrajectory: TrajectoryItem[] }> {
  const safeDays = Math.max(1, Math.min(365, Math.floor(days)));
  const res = await apiRequest<TrajectoryData>(
    baseUrl,
    jar,
    token,
    "GET",
    `/api/students/${studentId}/trajectory?days=${safeDays}`,
  );
  const raw = res.json?.data?.trajectory;
  const sortedTrajectory = Array.isArray(raw) ? sortTrajectoryDesc(raw) : [];
  return { ...res, sortedTrajectory };
}

export async function submitSelfDeclare(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
  studentId: number,
  location: string,
  remark?: string,
): Promise<
  ApiResponse<{
    success?: boolean;
    message?: string;
    location?: string;
    new_location_status?: number;
  }>
> {
  const body = remark ? { location, remark } : { location };
  return apiRequest(baseUrl, jar, token, "POST", `/api/students/${studentId}/self-declare`, body);
}

export async function fetchEngineMode(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
): Promise<ApiResponse<EngineModeData>> {
  return apiRequest(baseUrl, jar, token, "GET", "/api/warnings/engine-mode");
}

export async function fetchCalendarDatesByMonth(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
  year: number,
  month: number,
): Promise<ApiResponse<CalendarDateItem[]>> {
  return apiRequest(
    baseUrl,
    jar,
    token,
    "GET",
    `/api/calendar/calendar-dates/by-month?year=${year}&month=${month}`,
  );
}

export async function fetchEventTypes(
  baseUrl: string,
  jar: MemoryCookieJar,
  token: string,
): Promise<ApiResponse<EventTypeItem[]>> {
  return apiRequest(baseUrl, jar, token, "GET", "/api/event-types/");
}

export interface CstNowParts {
  year: number;
  month: number;
  dateStr: string;
  hm: string;
}

const CST_OFFSET_MS = 8 * 3_600_000;
const HOLIDAY_DAY_TYPES = new Set([3, 4, 5]);
const DEFAULT_TRAJECTORY_HOLE_HOURS = 24;
const DEFAULT_LEAD_HOURS = 6;

export function getCstNowParts(nowMs = Date.now()): CstNowParts {
  const shifted = new Date(nowMs + CST_OFFSET_MS).toISOString();
  const dateStr = shifted.slice(0, 10);
  return {
    year: Number(dateStr.slice(0, 4)),
    month: Number(dateStr.slice(5, 7)),
    dateStr,
    hm: shifted.slice(11, 16),
  };
}

export function parseTrajectoryTimestampMs(
  item: Pick<TrajectoryItem, "date" | "time" | "sortKey"> | null | undefined,
): number | null {
  if (!item) return null;
  const sortKey = item.sortKey ?? buildTrajectorySortKey(item);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(sortKey)) return null;
  const ms = Date.parse(`${sortKey.replace(" ", "T")}+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

function isHmInRange(hm: string, start: string, end: string): boolean {
  if (start <= end) return hm >= start && hm < end;
  return hm >= start || hm < end;
}

function resolveExitThresholdHours(
  exitEvent: EventTypeItem | undefined,
  dayType: number | null,
  hm: string,
): number | null {
  if (!exitEvent || exitEvent.is_enabled === false) return null;
  const windows = exitEvent.config_json?.time_windows;
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const dayRange = exitEvent.config_json?.exit_school_config?.day_range;
  const isDaytime =
    dayRange?.start && dayRange?.end ? isHmInRange(hm, dayRange.start, dayRange.end) : true;
  const targetPeriod = isDaytime ? "白天" : "晚间";
  const targetCalendar = dayType === 1 ? "周末" : "行课日";
  const matched = windows.find(
    (w) => w.calendar_type === targetCalendar && w.period === targetPeriod,
  );
  return typeof matched?.threshold_value === "number" ? matched.threshold_value : null;
}

export function evaluateSmartSkip(input: {
  engineMode: EngineModeData | null;
  todayCalendar: CalendarDateItem | null;
  eventTypes: EventTypeItem[] | null;
  latestTrajectory: TrajectoryItem | null;
  currentStatus: number | undefined;
  targetLocation: string;
  minGapHoursOverride: number | null;
  warnings?: string[];
  nowMs?: number;
}): SmartSkipDecision {
  const nowMs = input.nowMs ?? Date.now();
  const cstNow = getCstNowParts(nowMs);
  const warnings = [...(input.warnings ?? [])];

  const engineMode = input.engineMode?.mode ?? null;
  const engineModeLabel = input.engineMode?.mode_label ?? null;
  const dayType = input.todayCalendar?.day_type ?? null;
  const dayTypeLabel = dayType !== null ? (DAY_TYPE_MAP[dayType] ?? String(dayType)) : null;

  const holeEvent = input.eventTypes?.find((e) => e.event_code === "TRAJECTORY_HOLE");
  const exitEvent = input.eventTypes?.find((e) => e.event_code === "EXIT_SCHOOL");
  const trajectoryHoleEnabled = holeEvent ? holeEvent.is_enabled !== false : null;
  const rawHoleHours = holeEvent?.config_json?.trajectory_hole_hours;
  const trajectoryHoleHours =
    typeof rawHoleHours === "number" && Number.isFinite(rawHoleHours) && rawHoleHours > 0
      ? rawHoleHours
      : DEFAULT_TRAJECTORY_HOLE_HOURS;
  const gapTriggerHours =
    input.minGapHoursOverride !== null
      ? input.minGapHoursOverride
      : Math.max(1, trajectoryHoleHours - DEFAULT_LEAD_HOURS);
  const exitThresholdHours = resolveExitThresholdHours(exitEvent, dayType, cstNow.hm);

  const lastMs = parseTrajectoryTimestampMs(input.latestTrajectory);
  const hoursSinceLastTrajectory =
    lastMs !== null ? Number(Math.max(0, (nowMs - lastMs) / 3_600_000).toFixed(2)) : null;

  const base = {
    engineMode,
    engineModeLabel,
    todayDate: cstNow.dateStr,
    dayType,
    dayTypeLabel,
    hoursSinceLastTrajectory,
    trajectoryHoleEnabled,
    trajectoryHoleHours,
    gapTriggerHours,
    exitThresholdHours,
    warnings,
  };

  if (engineMode === "holiday") {
    return {
      ...base,
      shouldSkip: true,
      reason: `预警引擎处于节假日模式 (${engineModeLabel ?? "holiday"})`,
    };
  }

  if (dayType !== null && HOLIDAY_DAY_TYPES.has(dayType)) {
    return {
      ...base,
      shouldSkip: true,
      reason: `今日 (${cstNow.dateStr}) 为${dayTypeLabel ?? dayType}`,
    };
  }

  if (
    input.currentStatus === 1 &&
    input.targetLocation !== "离校" &&
    exitThresholdHours !== null &&
    (hoursSinceLastTrajectory === null ||
      hoursSinceLastTrajectory >= Math.max(1, exitThresholdHours - 1))
  ) {
    return {
      ...base,
      shouldSkip: false,
      reason:
        hoursSinceLastTrajectory === null
          ? `当前为离校状态且近 7 天无轨迹，需报备`
          : `当前为离校状态，距上次轨迹 ${hoursSinceLastTrajectory}h，临近/超过今日离校阈值 ${exitThresholdHours}h`,
    };
  }

  if (trajectoryHoleEnabled === false && input.minGapHoursOverride === null) {
    return {
      ...base,
      shouldSkip: true,
      reason: "轨迹黑洞预警已停用且当前不在需补报的离校状态",
    };
  }

  if (hoursSinceLastTrajectory === null) {
    return {
      ...base,
      shouldSkip: false,
      reason: "近 7 天无轨迹记录，需报备",
    };
  }

  if (hoursSinceLastTrajectory >= gapTriggerHours) {
    return {
      ...base,
      shouldSkip: false,
      reason: `距上次轨迹 ${hoursSinceLastTrajectory}h，已达智能报备阈值 ${gapTriggerHours}h（轨迹黑洞阈值 ${trajectoryHoleHours}h）`,
    };
  }

  return {
    ...base,
    shouldSkip: true,
    reason: `距上次轨迹仅 ${hoursSinceLastTrajectory}h，未达智能报备阈值 ${gapTriggerHours}h（轨迹黑洞阈值 ${trajectoryHoleHours}h）`,
  };
}
