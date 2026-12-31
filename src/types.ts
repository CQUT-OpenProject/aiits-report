export const LOCATION_ENUM = {
  1: "离校",
  2: "在校不在寝",
  3: "在寝",
} as const;

export type LocationStatusCode = keyof typeof LOCATION_ENUM;
export type LocationLabel = (typeof LOCATION_ENUM)[LocationStatusCode];

export const DAY_TYPE_MAP: Record<number, string> = {
  0: "上课日",
  1: "周末",
  2: "调休上班日",
  3: "法定节假日",
  4: "寒假",
  5: "暑假",
};

export interface EngineModeData {
  mode?: string;
  mode_label?: string;
  updated_at?: string;
}

export interface CalendarDateItem {
  date: string;
  day_type: number;
  term_name?: string;
  remark?: string;
}

export interface ExitSchoolTimeWindow {
  period?: string;
  calendar_type?: string;
  threshold_type?: string;
  threshold_value?: number;
  red_line?: string;
}

export interface EventTypeItem {
  event_code: string;
  event_name?: string;
  is_enabled?: boolean;
  config_json?: {
    trajectory_hole_hours?: number;
    time_windows?: ExitSchoolTimeWindow[];
    exit_school_config?: {
      day_range?: { start?: string; end?: string };
      night_range?: { start?: string; end?: string };
    };
  };
}

export interface SmartSkipDecision {
  shouldSkip: boolean;
  reason: string;
  engineMode: string | null;
  engineModeLabel: string | null;
  todayDate: string;
  dayType: number | null;
  dayTypeLabel: string | null;
  hoursSinceLastTrajectory: number | null;
  trajectoryHoleEnabled: boolean | null;
  trajectoryHoleHours: number;
  gapTriggerHours: number;
  exitThresholdHours: number | null;
  warnings: string[];
}

export interface AppConfig {
  rootDir: string;
  loadedFrom: string[];
  account: string;
  password: string;
  aiitsBaseUrl: string;
  uisBaseUrl: string;
  appCode: string;
  serviceUrl: string;
  browserPath: string;
  cookieHeader: string;
  location: string;
  remark: string;
}

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
}

export interface CookieStoreFile {
  savedAt: string;
  baseUrl: string;
  source: string;
  cookies: StoredCookie[];
}

export interface JwtMeta {
  validFormat: boolean;
  exp?: string | null;
  isExpired?: boolean | null;
  ttlHours?: number | null;
  totalLifetimeHours?: number | null;
}

export interface SessionStoreFile {
  savedAt: string;
  token: string;
  meta: JwtMeta | null;
}

export interface StudentProfile {
  id: number;
  location_status?: number;
  [key: string]: unknown;
}

export interface TrajectoryExtendedInfo {
  source?: string;
  [key: string]: unknown;
}

export interface TrajectoryItem {
  time: string;
  date: string;
  action: string;
  device_id?: string;
  action_code?: number;
  supplementary_info?: string;
  extended_info?: TrajectoryExtendedInfo;
  /** Normalized full timestamp "YYYY-MM-DD HH:mm:ss" computed client-side. */
  sortKey?: string;
}

export interface TrajectoryData {
  trajectory: TrajectoryItem[];
}

export interface ApiResponse<T = unknown> {
  status: number;
  contentType: string;
  wafBlocked: boolean;
  json: { code?: number; data?: T; message?: string } | null;
  text: string;
}
