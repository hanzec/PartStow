import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  mockInvoke,
  mockWin,
  mockAppConfigDir,
  mockJoin,
  mockExists,
  mockMkdir,
  mockReadTextFile,
  mockWriteTextFile,
} = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockWin: {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    close: vi.fn(async () => {}),
    onResized: vi.fn(async () => () => {}),
  },
  mockAppConfigDir: vi.fn(async () => "/home/test/.config/dev.partstow.desktop"),
  mockJoin: vi.fn(async (...parts: string[]) => parts.join("/")),
  mockExists: vi.fn(async () => true),
  mockMkdir: vi.fn(async () => {}),
  mockReadTextFile: vi.fn(async () =>
    JSON.stringify({
      database: { url: "sqlite:////home/test/.local/share/dev.partstow.desktop/partstow.db" },
      auth: { mode: "local" },
    }),
  ),
  mockWriteTextFile: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mockWin,
}));

vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: mockAppConfigDir,
  join: mockJoin,
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  BaseDirectory: { AppConfig: 13 },
  exists: mockExists,
  mkdir: mockMkdir,
  readTextFile: mockReadTextFile,
  writeTextFile: mockWriteTextFile,
}));

import { AppRoutes } from "../App";
import { api } from "../api/client";
import { buildMysqlDatabaseUrl, parseMysqlDatabaseUrl } from "../api/transport";
import { AuthGate } from "./AuthGate";
import { ToastProvider } from "./ToastContext";

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

describe("Desktop Tauri UDS transport & windowed navigation chrome", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockInvoke.mockReset();
    mockWriteTextFile.mockClear();
    mockMkdir.mockClear();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  it("routes API and CSV export through Tauri UDS IPC when __TAURI_INTERNALS__ is present", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "get_desktop_info") {
        return {
          isDesktop: true,
          version: "0.1.0",
          transport: "unix-socket",
          endpoint: "/tmp/ps-1000-42/api.sock",
          databasePath: "/home/test/.local/share/dev.partstow.desktop/partstow.db",
          configPath: "/home/test/.config/dev.partstow.desktop/server.json",
          defaultSqliteUrl: "sqlite:////home/test/.local/share/dev.partstow.desktop/partstow.db",
          databaseBackend: "sqlite",
          databaseUrlMasked: "sqlite:////home/test/.local/share/dev.partstow.desktop/partstow.db",
          backendStatus: "connected",
          backendError: null,
          backendPid: 4242,
        };
      }
      if (cmd === "api_request") {
        const req = args.request as { method: string; path: string };
        if (req.path === "/api/auth/me") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8(JSON.stringify({ mode: "local", actor: "local" })),
          };
        }
        if (req.path === "/api/inventory/summary") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8(
              JSON.stringify({
                sku_count: 1,
                unavailable_sku_count: 0,
                quantity: 10,
                reserved: 0,
                available: 10,
                amount: "2.000000",
              }),
            ),
          };
        }
        if (req.path.startsWith("/api/parts")) {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8(
              JSON.stringify([
                {
                  id: 1,
                  sku: "C8888",
                  name: "陶瓷电容",
                  model: "0402X",
                  package: "0402",
                  location: "C3",
                  quantity: 10,
                  reserved: 0,
                  available: 10,
                  amount: "2.000000",
                  latest_price: "0.200000",
                  average_cost: "0.200000",
                },
              ]),
            ),
          };
        }
        if (req.path === "/api/batches/7/purchase.csv") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/csv; charset=utf-8" },
            bodyBase64: toBase64Utf8("SKU,数量\nC8888,5\n"),
          };
        }
      }
      if (cmd === "save_export_file") {
        return { saved: true, path: "/tmp/batch-7-purchase.csv" };
      }
      throw new Error(`Unexpected IPC cmd: ${cmd}`);
    });

    render(
      <MemoryRouter initialEntries={["/inventory"]}>
        <ToastProvider>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("C8888")).toBeInTheDocument();
    });
    expect(screen.getByText("陶瓷电容")).toBeInTheDocument();
    expect(screen.getByText("已连接 · 本地 Unix Socket")).toBeInTheDocument();
    expect(screen.getByText("…/ps-1000-42/api.sock")).toBeInTheDocument();
    expect(screen.getByText("…/dev.partstow.desktop/partstow.db")).toBeInTheDocument();

    const csvResult = await api.downloadPurchaseCsv(7);
    expect(csvResult.savedPath).toBe("/tmp/batch-7-purchase.csv");
    expect(csvResult.text).toContain("C8888,5");

    fireEvent.click(screen.getByRole("button", { name: "最小化" }));
    fireEvent.click(screen.getByRole("button", { name: "最大化" }));
    await waitFor(() => {
      expect(mockWin.minimize).toHaveBeenCalledTimes(1);
      expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(1);
    });
  });

  it("supports Back, Forward, and Reload navigation in desktop shell mode", async () => {
    window.history.replaceState({}, "", "/inventory?desktop=1");
    let partsCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/auth/me")) {
        return new Response(JSON.stringify({ mode: "local", actor: "local" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.startsWith("/api/inventory/summary")) {
        return new Response(
          JSON.stringify({
            sku_count: 0,
            unavailable_sku_count: 0,
            quantity: 0,
            reserved: 0,
            available: 0,
            amount: "0.000000",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/parts")) {
        partsCalls += 1;
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.startsWith("/api/projects")) {
        return new Response(JSON.stringify([{ id: 1, name: "主控板", note: "", versions: [] }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    render(
      <MemoryRouter initialEntries={["/inventory?desktop=1"]}>
        <ToastProvider>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </ToastProvider>
      </MemoryRouter>,
    );

    const backBtn = await screen.findByRole("button", { name: "后退" });
    const forwardBtn = screen.getByRole("button", { name: "前进" });
    const reloadBtn = screen.getByRole("button", { name: "刷新当前视图" });

    expect(backBtn).toBeDisabled();
    expect(forwardBtn).toBeDisabled();
    await waitFor(() => {
      expect(partsCalls).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getByRole("link", { name: /项目与版本/ }));
    await waitFor(() => {
      expect(screen.getByText("主控板")).toBeInTheDocument();
    });
    expect(backBtn).toBeEnabled();
    expect(forwardBtn).toBeDisabled();

    fireEvent.click(backBtn);
    await waitFor(() => {
      expect(partsCalls).toBeGreaterThanOrEqual(2);
    });
    expect(forwardBtn).toBeEnabled();

    fireEvent.click(forwardBtn);
    await waitFor(() => {
      expect(screen.getByText("主控板")).toBeInTheDocument();
    });

    const beforeReloadCalls = partsCalls;
    fireEvent.click(backBtn);
    await waitFor(() => {
      expect(partsCalls).toBeGreaterThan(beforeReloadCalls);
    });

    const countBeforeReload = partsCalls;
    fireEvent.click(reloadBtn);
    await waitFor(() => {
      expect(partsCalls).toBeGreaterThan(countBeforeReload);
    });
  });

  it("writes external MySQL server configuration into Tauri AppConfig directory and restarts backend", async () => {
    const built = buildMysqlDatabaseUrl({
      host: "mysql.internal",
      port: "3307",
      database: "partstow_prod",
      user: "eng_user",
      password: "p@ss/w#rd",
      charset: "utf8mb4",
    });
    expect(built).toBe(
      "mysql+pymysql://eng_user:p%40ss%2Fw%23rd@mysql.internal:3307/partstow_prod?charset=utf8mb4",
    );
    const parsed = parseMysqlDatabaseUrl(built);
    expect(parsed).toEqual({
      host: "mysql.internal",
      port: "3307",
      database: "partstow_prod",
      user: "eng_user",
      password: "p@ss/w#rd",
      charset: "utf8mb4",
    });

    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    let currentBackend = "sqlite";
    let currentMasked = "sqlite:////home/test/.local/share/dev.partstow.desktop/partstow.db";

    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "get_desktop_info") {
        return {
          isDesktop: true,
          version: "0.1.0",
          transport: "unix-socket",
          endpoint: "/tmp/ps-1000-42/api.sock",
          databasePath: "/home/test/.local/share/dev.partstow.desktop/partstow.db",
          configPath: "/home/test/.config/dev.partstow.desktop/server.json",
          defaultSqliteUrl: "sqlite:////home/test/.local/share/dev.partstow.desktop/partstow.db",
          databaseBackend: currentBackend,
          databaseUrlMasked: currentMasked,
          backendStatus: "connected",
          backendError: null,
          backendPid: 4242,
        };
      }
      if (cmd === "restart_backend") {
        currentBackend = "mysql";
        currentMasked = "mysql+pymysql://eng_user:***@mysql.internal:3307/partstow_prod?charset=utf8mb4";
        mockReadTextFile.mockResolvedValueOnce(
          JSON.stringify({
            database: { url: built },
            auth: { mode: "local" },
          }),
        );
        return {
          isDesktop: true,
          version: "0.1.0",
          transport: "unix-socket",
          endpoint: "/tmp/ps-1000-42/api.sock",
          databasePath: "/home/test/.local/share/dev.partstow.desktop/partstow.db",
          configPath: "/home/test/.config/dev.partstow.desktop/server.json",
          defaultSqliteUrl: "sqlite:////home/test/.local/share/dev.partstow.desktop/partstow.db",
          databaseBackend: currentBackend,
          databaseUrlMasked: currentMasked,
          backendStatus: "connected",
          backendError: null,
          backendPid: 4243,
        };
      }
      if (cmd === "api_request") {
        const req = args.request as { method: string; path: string };
        if (req.path === "/api/auth/me") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8(JSON.stringify({ mode: "local", actor: "local" })),
          };
        }
        if (req.path === "/api/auth/plugin-tokens") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8("[]"),
          };
        }
        if (req.path === "/health") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8(JSON.stringify({ status: "ok" })),
          };
        }
        if (req.path === "/api/system/config") {
          return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyBase64: toBase64Utf8(
              JSON.stringify({
                config_path: "/home/test/.config/dev.partstow.desktop/server.json",
                database_backend: currentBackend,
                database_url_masked: currentMasked,
                auth_mode: "local",
              }),
            ),
          };
        }
      }
      throw new Error(`Unexpected IPC cmd: ${cmd}`);
    });

    render(
      <MemoryRouter initialEntries={["/settings"]}>
        <ToastProvider>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </ToastProvider>
      </MemoryRouter>,
    );

    const mysqlBtn = await screen.findByRole("button", { name: "外部 MySQL" });
    fireEvent.click(mysqlBtn);

    fireEvent.change(screen.getByLabelText("MySQL 主机"), { target: { value: "mysql.internal" } });
    fireEvent.change(screen.getByLabelText("端口"), { target: { value: "3307" } });
    fireEvent.change(screen.getByLabelText("数据库名 (须使用 utf8mb4)"), {
      target: { value: "partstow_prod" },
    });
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "eng_user" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "p@ss/w#rd" } });

    expect((screen.getByLabelText(/标准数据库连接 URL/) as HTMLInputElement).value).toBe(built);

    fireEvent.click(screen.getByRole("button", { name: /写入系统目录配置并应用/ }));

    await waitFor(() => {
      expect(mockWriteTextFile).toHaveBeenCalledTimes(1);
    });
    expect(mockMkdir).toHaveBeenCalledWith("", { baseDir: 13, recursive: true });
    const [writtenFilename, writtenContent, writeOpts] = mockWriteTextFile.mock.calls[0] as unknown as [
      string,
      string,
      { baseDir: number },
    ];
    expect(writtenFilename).toBe("server.json");
    expect(writeOpts).toEqual({ baseDir: 13 });
    expect(JSON.parse(writtenContent).database.url).toBe(built);

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("restart_backend");
      expect(screen.getByText("MySQL 外部库")).toBeInTheDocument();
    });

    const logos = screen.getAllByAltText("PartStow Logo") as HTMLImageElement[];
    expect(logos.length).toBeGreaterThanOrEqual(2);
    for (const logo of logos) {
      expect(logo.getAttribute("src")).toBe("/static/logo.svg");
    }
  });
});
