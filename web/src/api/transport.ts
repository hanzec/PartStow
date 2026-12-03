import { invoke } from "@tauri-apps/api/core";
import { appConfigDir, join } from "@tauri-apps/api/path";
import { BaseDirectory, exists, mkdir, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";

export const DESKTOP_CONFIG_FILENAME = "server.json";

export interface DesktopInfo {
  isDesktop: boolean;
  version: string;
  transport: string;
  endpoint: string;
  databasePath: string;
  configPath: string;
  defaultSqliteUrl: string;
  databaseBackend: "sqlite" | "mysql" | string;
  databaseUrlMasked: string;
  backendStatus: "starting" | "connected" | "error" | "stopped" | string;
  backendError?: string | null;
  backendPid?: number | null;
}

export interface DesktopServerConfig {
  database: {
    url: string;
  };
  auth?: {
    mode?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface MysqlUrlParts {
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  charset: string;
}

export interface SaveExportResult {
  saved: boolean;
  path?: string | null;
}

interface TauriApiResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

export function isDesktopPreviewQuery(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const params = new URLSearchParams(window.location.search);
  const flag = params.get("desktop");
  try {
    if (flag === "1") {
      window.sessionStorage.setItem("partstow.desktopPreview", "1");
      return true;
    }
    if (flag === "0") {
      window.sessionStorage.removeItem("partstow.desktopPreview");
      return false;
    }
    return window.sessionStorage.getItem("partstow.desktopPreview") === "1";
  } catch {
    return flag === "1";
  }
}

export function isDesktopShell(): boolean {
  return isTauriRuntime() || isDesktopPreviewQuery();
}

export function detectDatabaseBackend(url: string): "sqlite" | "mysql" {
  return url.trim().toLowerCase().startsWith("mysql") ? "mysql" : "sqlite";
}

export function buildMysqlDatabaseUrl(parts: MysqlUrlParts): string {
  const host = parts.host.trim() || "127.0.0.1";
  const port = parts.port.trim() || "3306";
  const database = parts.database.trim() || "partstow";
  const user = parts.user.trim();
  const password = parts.password;
  const charset = parts.charset.trim() || "utf8mb4";

  const authSegment = user
    ? password
      ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}@`
      : `${encodeURIComponent(user)}@`
    : "";
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const query = charset ? `?charset=${encodeURIComponent(charset)}` : "";
  return `mysql+pymysql://${authSegment}${formattedHost}:${port}/${encodeURIComponent(database)}${query}`;
}

export function parseMysqlDatabaseUrl(rawUrl: string): MysqlUrlParts {
  const fallback: MysqlUrlParts = {
    host: "127.0.0.1",
    port: "3306",
    database: "partstow",
    user: "partstow",
    password: "",
    charset: "utf8mb4",
  };
  const trimmed = rawUrl.trim();
  if (!detectDatabaseBackend(trimmed).startsWith("mysql")) {
    return fallback;
  }
  try {
    const httpLike = trimmed.replace(/^mysql(?:\+[a-z0-9_]+)?:/i, "http:");
    const parsed = new URL(httpLike);
    const dbName = parsed.pathname.replace(/^\/+/, "");
    return {
      host: parsed.hostname.replace(/^\[|\]$/g, "") || fallback.host,
      port: parsed.port || fallback.port,
      database: dbName ? decodeURIComponent(dbName) : fallback.database,
      user: parsed.username ? decodeURIComponent(parsed.username) : "",
      password: parsed.password ? decodeURIComponent(parsed.password) : "",
      charset: parsed.searchParams.get("charset") || fallback.charset,
    };
  } catch {
    return fallback;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (!base64) {
    return new Uint8Array(0);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function getDesktopInfo(): Promise<DesktopInfo | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<DesktopInfo>("get_desktop_info");
}

export async function getDesktopConfigPath(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const dir = await appConfigDir();
  return join(dir, DESKTOP_CONFIG_FILENAME);
}

export async function readDesktopServerConfig(): Promise<{
  path: string;
  config: DesktopServerConfig;
} | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const dir = await appConfigDir();
  const fullPath = await join(dir, DESKTOP_CONFIG_FILENAME);
  const hasFile = await exists(DESKTOP_CONFIG_FILENAME, { baseDir: BaseDirectory.AppConfig });
  if (!hasFile) {
    return null;
  }
  const content = await readTextFile(DESKTOP_CONFIG_FILENAME, { baseDir: BaseDirectory.AppConfig });
  const parsed = JSON.parse(content) as DesktopServerConfig;
  return { path: fullPath, config: parsed };
}

export async function writeDesktopServerConfig(config: DesktopServerConfig): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Only available inside Tauri desktop application");
  }
  const dir = await appConfigDir();
  const fullPath = await join(dir, DESKTOP_CONFIG_FILENAME);
  await mkdir("", { baseDir: BaseDirectory.AppConfig, recursive: true });
  await writeTextFile(DESKTOP_CONFIG_FILENAME, `${JSON.stringify(config, null, 2)}\n`, {
    baseDir: BaseDirectory.AppConfig,
  });
  return fullPath;
}

export async function restartDesktopBackend(): Promise<DesktopInfo> {
  if (!isTauriRuntime()) {
    throw new Error("Only available inside Tauri desktop application");
  }
  return invoke<DesktopInfo>("restart_backend");
}

export async function saveDesktopExportFile(
  filename: string,
  bytes: Uint8Array,
): Promise<SaveExportResult> {
  return invoke<SaveExportResult>("save_export_file", {
    filename,
    contentBase64: bytesToBase64(bytes),
  });
}

export async function transportFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!isTauriRuntime()) {
    return fetch(input, init);
  }

  const headers: Record<string, string> = {};
  if (init.headers instanceof Headers) {
    init.headers.forEach((value, key) => {
      headers[key] = value;
    });
  } else if (Array.isArray(init.headers)) {
    for (const [key, value] of init.headers) {
      headers[key] = value;
    }
  } else if (init.headers) {
    for (const [key, value] of Object.entries(init.headers)) {
      if (value !== undefined) {
        headers[key] = String(value);
      }
    }
  }

  let bodyText: string | undefined;
  let bodyBase64: string | undefined;
  if (typeof init.body === "string") {
    bodyText = init.body;
  } else if (init.body instanceof Uint8Array) {
    bodyBase64 = bytesToBase64(init.body);
  } else if (init.body instanceof ArrayBuffer) {
    bodyBase64 = bytesToBase64(new Uint8Array(init.body));
  } else if (init.body !== undefined && init.body !== null) {
    bodyText = String(init.body);
  }

  const res = await invoke<TauriApiResponse>("api_request", {
    request: {
      method: (init.method ?? "GET").toUpperCase(),
      path: input,
      headers,
      bodyText: bodyText ?? null,
      bodyBase64: bodyBase64 ?? null,
    },
  });

  const bodyBytes = base64ToBytes(res.bodyBase64);
  const noBodyStatus = res.status < 200 || res.status === 204 || res.status === 304;
  return new Response(
    noBodyStatus
      ? null
      : (bodyBytes.buffer.slice(
          bodyBytes.byteOffset,
          bodyBytes.byteOffset + bodyBytes.byteLength,
        ) as ArrayBuffer),
    {
      status: res.status,
      statusText: res.statusText,
      headers: new Headers(res.headers),
    },
  );
}
