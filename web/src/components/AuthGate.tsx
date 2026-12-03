import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Database, LogIn, RefreshCw, ShieldAlert } from "lucide-react";
import { api, ApiError, formatError } from "../api/client";
import {
  getDesktopInfo,
  isTauriRuntime,
  restartDesktopBackend,
  writeDesktopServerConfig,
  type DesktopInfo,
} from "../api/transport";
import type { AuthMe } from "../api/types";
import { BrandLogo } from "./BrandLogo";

interface AuthContextValue {
  auth: AuthMe;
  logout: () => Promise<void>;
  refreshAuth: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthGate");
  return ctx;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthMe | null>(null);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState<{ status: number; message: string } | null>(null);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [recovering, setRecovering] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setBlocked(null);
    try {
      const me = await api.me();
      setAuth(me);
      setDesktopInfo(null);
    } catch (err) {
      if (err instanceof ApiError) {
        setBlocked({ status: err.status, message: err.message });
      } else {
        setBlocked({ status: 0, message: formatError(err) });
      }
      if (isTauriRuntime()) {
        getDesktopInfo()
          .then(setDesktopInfo)
          .catch(() => setDesktopInfo(null));
      }
      setAuth(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const logout = async () => {
    const res = await api.logout();
    if (res.logout_url) {
      window.location.href = res.logout_url;
      return;
    }
    await load();
  };

  const handleResetToSqlite = async () => {
    if (!desktopInfo?.defaultSqliteUrl) return;
    setRecovering(true);
    try {
      await writeDesktopServerConfig({
        database: { url: desktopInfo.defaultSqliteUrl },
        auth: { mode: "local" },
      });
      await restartDesktopBackend();
      await load();
    } catch (err) {
      setBlocked({ status: 0, message: formatError(err) });
    } finally {
      setRecovering(false);
    }
  };

  if (loading) {
    return (
      <div className="auth-screen">
        <div className="auth-card" style={{ textAlign: "center" }}>
          <div className="mono" style={{ fontWeight: 700, fontSize: "16px", marginBottom: "6px" }}>
            PartStow
          </div>
          <div style={{ color: "var(--ink-secondary)" }}>正在核验服务连接与当前身份…</div>
        </div>
      </div>
    );
  }

  if (!auth) {
    const isOAuth = blocked?.status === 401 && /\/api\/auth\/login/i.test(blocked.message);
    const isForwardAuth = blocked?.status === 401 && /authentik/i.test(blocked.message);
    const isForbidden = blocked?.status === 403;

    return (
      <div className="auth-screen">
        <div className="auth-card">
          <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "14px" }}>
            <BrandLogo size={28} />
            <div>
              <h1 style={{ margin: 0, fontSize: "18px", fontWeight: 700 }}>PartStow 库存台账</h1>
              <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                立创元件库存 · 移动加权成本 · 项目用料与资产
              </div>
            </div>
          </div>

          <div className={`banner ${isForbidden ? "banner-danger" : "banner-info"}`} style={{ marginBottom: "16px" }}>
            <div style={{ display: "flex", gap: "8px", alignItems: "flex-start" }}>
              <ShieldAlert size={18} style={{ flexShrink: 0, marginTop: "2px" }} />
              <div>
                <div style={{ fontWeight: 600, marginBottom: "2px" }}>
                  {isOAuth
                    ? "需要登录以访问库存"
                    : isForwardAuth
                      ? "未检测到反代认证会话"
                      : isForbidden
                        ? "当前访问来源被拒绝"
                        : "无法连接到 PartStow 服务"}
                </div>
                <div style={{ fontSize: "12.5px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {isOAuth
                    ? "当前实例启用了 OAuth 2.0 / OIDC 单点登录，请使用获准账号登录后继续。"
                    : isForwardAuth
                      ? "请确认您通过已配置 authentik outpost 的反向代理 HTTPS 地址访问本页。"
                      : blocked?.message}
                </div>
                {isTauriRuntime() && desktopInfo?.configPath && (
                  <div className="mono" style={{ fontSize: "11.5px", marginTop: "8px", opacity: 0.85 }}>
                    配置文件: {desktopInfo.configPath}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            {isOAuth && (
              <a href="/api/auth/login" className="btn btn-primary" style={{ textDecoration: "none" }}>
                <LogIn size={15} />
                前往身份提供方登录
              </a>
            )}
            <button type="button" className="btn" onClick={() => void load()} disabled={recovering}>
              <RefreshCw size={14} />
              重新检查状态
            </button>
            {isTauriRuntime() && desktopInfo?.defaultSqliteUrl && blocked?.status === 0 && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleResetToSqlite()}
                disabled={recovering}
              >
                <Database size={14} />
                {recovering ? "恢复中…" : "恢复默认内置 SQLite 并重启"}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={{ auth, logout, refreshAuth: load }}>
      {children}
    </AuthContext.Provider>
  );
}
