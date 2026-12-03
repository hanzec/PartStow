import { useCallback, useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import {
  Boxes,
  ClipboardCheck,
  Cpu,
  FolderKanban,
  LogOut,
  ScanBarcode,
  Settings,
} from "lucide-react";
import { isDesktopShell } from "../api/transport";
import { useAuth } from "./AuthGate";
import { BrandLogo } from "./BrandLogo";
import { DesktopStatusbar } from "./DesktopStatusbar";
import { DesktopTitlebar } from "./DesktopTitlebar";
import { AUTH_MODE_LABELS } from "../utils/format";

const NAV_ITEMS = [
  { to: "/inventory", label: "库存总览", icon: Boxes },
  { to: "/receiving", label: "收货与盘点", icon: ScanBarcode },
  { to: "/projects", label: "项目与版本", icon: FolderKanban },
  { to: "/batches", label: "备料与领退料", icon: ClipboardCheck },
  { to: "/settings", label: "设置与插件", icon: Settings },
];

export function AppShell() {
  const { auth, logout, refreshAuth } = useAuth();
  const location = useLocation();
  const fullPath = `${location.pathname}${location.search}`;
  const desktop = isDesktopShell();
  const [reloadToken, setReloadToken] = useState(0);
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle("desktop-shell", desktop);
    return () => {
      document.documentElement.classList.remove("desktop-shell");
    };
  }, [desktop]);

  const handleReload = useCallback(() => {
    setReloading(true);
    setReloadToken((prev) => prev + 1);
    void refreshAuth();
    window.setTimeout(() => setReloading(false), 320);
  }, [refreshAuth]);

  return (
    <div className={desktop ? "app-shell is-desktop" : "app-shell"}>
      {desktop ? <DesktopTitlebar onReload={handleReload} busyReload={reloading} /> : null}

      {/* Desktop Sidebar Rail */}
      <aside className="app-rail" aria-label="主导航">
        <div className="rail-brand">
          <BrandLogo size={26} />
          <div>
            <div className="rail-brand-title">PartStow</div>
            <div className="rail-brand-sub">EDA 元件库与用料账本</div>
          </div>
        </div>

        <nav className="rail-nav">
          <div className="rail-section-label">工作台</div>
          {NAV_ITEMS.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) => `rail-link ${isActive ? "active" : ""}`}
            >
              <Icon size={16} />
              <span>{label}</span>
            </NavLink>
          ))}

          <div className="rail-section-label" style={{ marginTop: "10px" }}>
            快捷入口
          </div>
          <Link
            to="/receiving?tab=scan"
            className={`rail-link ${fullPath === "/receiving?tab=scan" ? "active" : ""}`}
          >
            <ScanBarcode size={16} />
            <span>扫码收货</span>
          </Link>
          <Link
            to="/receiving?tab=import"
            className={`rail-link ${fullPath === "/receiving?tab=import" ? "active" : ""}`}
          >
            <Cpu size={16} />
            <span>导入商城订单</span>
          </Link>
        </nav>

        <div className="rail-footer">
          <div className="actor-pill">
            <span className="actor-name" title={auth.actor}>
              {auth.actor}
            </span>
            <span className="mode-tag">{AUTH_MODE_LABELS[auth.mode] ?? auth.mode}</span>
          </div>
          {auth.mode !== "local" && (
            <button
              type="button"
              className="btn btn-sm"
              style={{
                background: "#202d2a",
                borderColor: "#334743",
                color: "#e6ecea",
                width: "100%",
              }}
              onClick={() => void logout()}
            >
              <LogOut size={13} />
              退出会话
            </button>
          )}
        </div>
      </aside>

      {/* Mobile Compact Header & Scrollable Tab Nav */}
      {!desktop ? (
        <header className="mobile-bar">
          <div className="mobile-bar-top">
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <BrandLogo size={22} />
              <strong style={{ color: "#fff", fontSize: "15px" }}>PartStow</strong>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span className="mode-tag">{auth.actor}</span>
              {auth.mode !== "local" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ background: "#202d2a", borderColor: "#334743", color: "#fff" }}
                  onClick={() => void logout()}
                  aria-label="退出登录"
                >
                  <LogOut size={13} />
                </button>
              )}
            </div>
          </div>
          <nav className="mobile-nav-strip" aria-label="移动端导航">
            {NAV_ITEMS.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) => `rail-link ${isActive ? "active" : ""}`}
              >
                <Icon size={14} />
                <span>{label}</span>
              </NavLink>
            ))}
          </nav>
        </header>
      ) : null}

      {/* Main Content Area */}
      <main className="app-main">
        <div className="page-container">
          <Outlet key={reloadToken} />
        </div>
      </main>

      {desktop ? <DesktopStatusbar reloadToken={reloadToken} /> : null}
    </div>
  );
}
