import { useCallback, useEffect, useState } from "react";
import { Database, Plug, RefreshCw, ShieldCheck } from "lucide-react";
import { getDesktopInfo, isTauriRuntime, type DesktopInfo } from "../api/transport";
import { useAuth } from "./AuthGate";

interface DesktopStatusbarProps {
  reloadToken: number;
}

function shortenPath(path: string, segments = 2): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= segments) {
    return normalized;
  }
  return `…/${parts.slice(-segments).join("/")}`;
}

export function DesktopStatusbar({ reloadToken }: DesktopStatusbarProps) {
  const { auth } = useAuth();
  const inTauri = isTauriRuntime();
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const pollInfo = useCallback(async () => {
    if (!inTauri) {
      return;
    }
    setRefreshing(true);
    try {
      const next = await getDesktopInfo();
      setInfo(next);
    } catch {
      // Retain previous snapshot until next poll.
    } finally {
      setRefreshing(false);
    }
  }, [inTauri]);

  useEffect(() => {
    if (!inTauri) return;
    void pollInfo();
    const intervalMs = info?.backendStatus === "connected" ? 15000 : 600;
    const timer = window.setInterval(() => {
      void pollInfo();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [inTauri, info?.backendStatus, pollInfo, reloadToken]);

  let dotTone: "connected" | "starting" | "error" | "preview" = "preview";
  let statusText = "桌面预览模式 · HTTP API";
  let endpointLabel = window.location.host || "localhost";
  let endpointTitle = `当前调试地址: ${window.location.origin}`;

  if (inTauri) {
    if (!info || info.backendStatus === "starting") {
      dotTone = "starting";
      statusText = "正在启动本地引擎…";
    } else if (info.backendStatus === "connected") {
      dotTone = "connected";
      statusText =
        info.transport === "unix-socket"
          ? "已连接 · 本地 Unix Socket"
          : "已连接 · 本地 Loopback Socket";
    } else {
      dotTone = "error";
      statusText = `本地服务异常 (${info.backendStatus})`;
    }
    if (info) {
      endpointLabel = shortenPath(info.endpoint, 2);
      endpointTitle = `传输通道: ${info.transport}\n地址: ${info.endpoint}${
        info.backendPid ? `\nPID: ${info.backendPid}` : ""
      }${info.backendError ? `\n错误: ${info.backendError}` : ""}`;
    }
  }

  return (
    <footer className="desktop-statusbar" role="status" aria-label="桌面连接状态栏">
      <div className="desktop-statusbar-left">
        <span className="desktop-status-item" title={endpointTitle}>
          <span className={`desktop-status-dot is-${dotTone}`} aria-hidden="true" />
          <span>{statusText}</span>
        </span>

        <span className="desktop-status-sep" aria-hidden="true">
          |
        </span>

        <span className="desktop-status-item mono" title={endpointTitle}>
          <Plug size={12} />
          <span>{endpointLabel}</span>
        </span>

        {inTauri ? (
          <button
            type="button"
            className="desktop-status-refresh"
            onClick={() => void pollInfo()}
            disabled={refreshing}
            title="刷新连接状态"
            aria-label="刷新连接状态"
          >
            <RefreshCw size={11} className={refreshing ? "is-spinning" : undefined} />
          </button>
        ) : null}
      </div>

      <div className="desktop-statusbar-right">
        {info?.databaseUrlMasked ? (
          <span
            className="desktop-status-item mono"
            title={`数据库: ${info.databaseUrlMasked}\n配置文件: ${info.configPath}`}
          >
            <Database size={12} />
            <span>
              {info.databaseBackend === "mysql"
                ? "MySQL"
                : shortenPath(info.databasePath || info.databaseUrlMasked, 2)}
            </span>
          </span>
        ) : info?.databasePath ? (
          <span className="desktop-status-item mono" title={`SQLite 数据文件: ${info.databasePath}`}>
            <Database size={12} />
            <span>{shortenPath(info.databasePath, 2)}</span>
          </span>
        ) : null}

        {auth ? (
          <span className="desktop-status-item">
            <ShieldCheck size={12} />
            <span>
              {auth.actor} · {auth.mode}
            </span>
          </span>
        ) : null}

        {info?.version ? <span className="desktop-status-item mono">v{info.version}</span> : null}
      </div>
    </footer>
  );
}
