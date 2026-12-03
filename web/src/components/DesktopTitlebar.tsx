import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowLeft, ArrowRight, Copy, Minus, RotateCw, Square, X } from "lucide-react";
import { isTauriRuntime } from "../api/transport";
import { BrandLogo } from "./BrandLogo";

interface DesktopTitlebarProps {
  onReload: () => void;
  busyReload?: boolean;
}

const ROUTE_TITLES: Array<{ prefix: string; title: string }> = [
  { prefix: "/inventory", title: "库存总账" },
  { prefix: "/parts/", title: "元件详情与成本台账" },
  { prefix: "/receiving", title: "扫码收货与采购入库" },
  { prefix: "/orders/", title: "采购订单明细" },
  { prefix: "/projects/", title: "项目版本与资产工作台" },
  { prefix: "/projects", title: "项目与BOM管理" },
  { prefix: "/batches/", title: "打板备料与领退料" },
  { prefix: "/batches", title: "备料批次" },
  { prefix: "/settings", title: "认证、接口令牌与系统诊断" },
];

function resolveRouteTitle(pathname: string): string {
  const matched = ROUTE_TITLES.find((item) => pathname.startsWith(item.prefix));
  return matched ? matched.title : "电子元件库存与项目用料台账";
}

async function getCurrentTauriWindow() {
  return getCurrentWindow();
}

export function DesktopTitlebar({ onReload, busyReload = false }: DesktopTitlebarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const inTauri = isTauriRuntime();

  const historyKeysRef = useRef<string[]>([location.key || "initial"]);
  const [navState, setNavState] = useState<{
    index: number;
    length: number;
  }>({ index: 0, length: 1 });
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    const key = location.key || `${location.pathname}${location.search}`;
    const stack = historyKeysRef.current;

    setNavState((prev) => {
      if (navigationType === "PUSH") {
        const nextStack = [...stack.slice(0, prev.index + 1), key];
        historyKeysRef.current = nextStack;
        return { index: nextStack.length - 1, length: nextStack.length };
      }
      if (navigationType === "REPLACE") {
        const nextStack = [...stack];
        nextStack[prev.index] = key;
        historyKeysRef.current = nextStack;
        return { index: prev.index, length: nextStack.length };
      }
      const existingIdx = stack.lastIndexOf(key);
      if (existingIdx >= 0) {
        return { index: existingIdx, length: stack.length };
      }
      return prev;
    });
  }, [location.key, location.pathname, location.search, navigationType]);

  const canGoBack = navState.index > 0;
  const canGoForward = navState.index < navState.length - 1;

  useEffect(() => {
    if (!inTauri) return;
    let active = true;
    let unlisten: (() => void) | undefined;

    void getCurrentTauriWindow()
      .then(async (win) => {
        if (!active) return;
        setIsMaximized(await win.isMaximized());
        unlisten = await win.onResized(async () => {
          if (active) {
            setIsMaximized(await win.isMaximized());
          }
        });
      })
      .catch(() => {
        // Ignore non-desktop window handle errors in test environments.
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [inTauri]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && event.key === "ArrowLeft" && canGoBack) {
        event.preventDefault();
        navigate(-1);
        return;
      }
      if (event.altKey && event.key === "ArrowRight" && canGoForward) {
        event.preventDefault();
        navigate(1);
        return;
      }
      if (event.key === "F5" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "r")) {
        event.preventDefault();
        onReload();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [canGoBack, canGoForward, navigate, onReload]);

  const handleMinimize = async () => {
    if (!inTauri) return;
    const win = await getCurrentTauriWindow();
    await win.minimize();
  };

  const handleToggleMaximize = async () => {
    if (!inTauri) return;
    const win = await getCurrentTauriWindow();
    await win.toggleMaximize();
    setIsMaximized(await win.isMaximized());
  };

  const handleClose = async () => {
    if (!inTauri) return;
    const win = await getCurrentTauriWindow();
    await win.close();
  };

  const pageTitle = resolveRouteTitle(location.pathname);

  return (
    <header className="desktop-titlebar" data-tauri-drag-region>
      <div className="desktop-titlebar-left">
        <div className="desktop-brand" data-tauri-drag-region>
          <span className="desktop-brand-mark" aria-hidden="true">
            <BrandLogo size={16} />
          </span>
          <span className="desktop-brand-name">PartStow</span>
        </div>

        <div className="desktop-nav-group" role="group" aria-label="窗口历史导航">
          <button
            type="button"
            className="desktop-nav-btn"
            onClick={() => navigate(-1)}
            disabled={!canGoBack}
            title="后退 (Alt + ←)"
            aria-label="后退"
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="desktop-nav-btn"
            onClick={() => navigate(1)}
            disabled={!canGoForward}
            title="前进 (Alt + →)"
            aria-label="前进"
          >
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            className={`desktop-nav-btn ${busyReload ? "is-spinning" : ""}`}
            onClick={onReload}
            title="刷新当前视图 (F5)"
            aria-label="刷新当前视图"
          >
            <RotateCw size={13} />
          </button>
        </div>
      </div>

      <div
        className="desktop-titlebar-center"
        data-tauri-drag-region
        onDoubleClick={() => {
          void handleToggleMaximize();
        }}
      >
        <span className="desktop-route-title" data-tauri-drag-region>
          {pageTitle}
        </span>
        {!inTauri ? <span className="desktop-preview-tag">桌面预览</span> : null}
      </div>

      <div className="desktop-window-controls" role="group" aria-label="窗口控制">
        <button
          type="button"
          className="desktop-win-btn"
          onClick={() => void handleMinimize()}
          disabled={!inTauri}
          title={inTauri ? "最小化" : "仅桌面客户端窗口可用"}
          aria-label="最小化"
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          className="desktop-win-btn"
          onClick={() => void handleToggleMaximize()}
          disabled={!inTauri}
          title={inTauri ? (isMaximized ? "还原窗口" : "最大化") : "仅桌面客户端窗口可用"}
          aria-label={isMaximized ? "还原窗口" : "最大化"}
        >
          {isMaximized ? <Copy size={12} /> : <Square size={12} />}
        </button>
        <button
          type="button"
          className="desktop-win-btn desktop-win-btn-close"
          onClick={() => void handleClose()}
          disabled={!inTauri}
          title={inTauri ? "关闭窗口" : "仅桌面客户端窗口可用"}
          aria-label="关闭窗口"
        >
          <X size={14} />
        </button>
      </div>
    </header>
  );
}
