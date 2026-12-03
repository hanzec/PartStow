import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Database, ExternalLink, KeyRound, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { api, formatError } from "../api/client";
import {
  buildMysqlDatabaseUrl,
  detectDatabaseBackend,
  getDesktopConfigPath,
  getDesktopInfo,
  isDesktopShell,
  isTauriRuntime,
  parseMysqlDatabaseUrl,
  readDesktopServerConfig,
  restartDesktopBackend,
  writeDesktopServerConfig,
  type DesktopInfo,
  type MysqlUrlParts,
} from "../api/transport";
import type { IssuedToken, TokenView } from "../api/types";
import { AUTH_MODE_LABELS, formatDateTime } from "../utils/format";
import { useAuth } from "../components/AuthGate";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { useToast } from "../components/ToastContext";

interface SystemConfigSummary {
  config_path: string | null;
  database_backend: string;
  database_url_masked: string;
  auth_mode: string;
}

export function SettingsPage() {
  const { auth, logout, refreshAuth } = useAuth();
  const { pushToast } = useToast();
  const [tokens, setTokens] = useState<TokenView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [healthOk, setHealthOk] = useState<boolean | null>(null);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [sysConfig, setSysConfig] = useState<SystemConfigSummary | null>(null);
  const [resolvedConfigPath, setResolvedConfigPath] = useState<string>("");

  // External database configuration state (Desktop Tauri AppConfig / Preview)
  const [dbMode, setDbMode] = useState<"sqlite" | "mysql">("sqlite");
  const [dbUrlInput, setDbUrlInput] = useState("");
  const [mysqlParts, setMysqlParts] = useState<MysqlUrlParts>({
    host: "127.0.0.1",
    port: "3306",
    database: "partstow",
    user: "partstow",
    password: "",
    charset: "utf8mb4",
  });
  const [configBusy, setConfigBusy] = useState(false);
  const [configError, setConfigError] = useState("");

  // Create Token Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("EasyEDA Pro 扩展");
  const [scopeRead, setScopeRead] = useState(true);
  const [scopeWrite, setScopeWrite] = useState(true);
  const [expiresDays, setExpiresDays] = useState("90");
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState("");

  // Newly issued one-time token
  const [issuedToken, setIssuedToken] = useState<IssuedToken | null>(null);
  const [copiedKey, setCopiedKey] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [list, hRes, dInfo, sCfg, diskCfg, cfgPathFromTauri] = await Promise.all([
        api.listPluginTokens(),
        api.checkHealth(),
        isTauriRuntime() ? getDesktopInfo().catch(() => null) : Promise.resolve(null),
        api.systemConfig().catch(() => null),
        isTauriRuntime() ? readDesktopServerConfig().catch(() => null) : Promise.resolve(null),
        isTauriRuntime() ? getDesktopConfigPath().catch(() => null) : Promise.resolve(null),
      ]);
      setTokens(list);
      setHealthOk(hRes);
      setDesktopInfo(dInfo);
      if (sCfg && typeof sCfg.database_url_masked === "string") {
        setSysConfig(sCfg);
      } else {
        setSysConfig(null);
      }
      const nextPath = cfgPathFromTauri || diskCfg?.path || dInfo?.configPath || "";
      setResolvedConfigPath(nextPath);

      const activeUrl =
        diskCfg?.config?.database?.url ||
        dInfo?.databaseUrlMasked ||
        dInfo?.defaultSqliteUrl ||
        sCfg?.database_url_masked ||
        "";
      if (activeUrl) {
        const backend = detectDatabaseBackend(activeUrl);
        setDbMode(backend);
        setDbUrlInput(activeUrl);
        if (backend === "mysql") {
          setMysqlParts(parseMysqlDatabaseUrl(activeUrl));
        }
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateMysqlField = (field: keyof MysqlUrlParts, value: string) => {
    setMysqlParts((prev) => {
      const next = { ...prev, [field]: value };
      setDbUrlInput(buildMysqlDatabaseUrl(next));
      return next;
    });
  };

  const handleSelectDbMode = (mode: "sqlite" | "mysql") => {
    setDbMode(mode);
    setConfigError("");
    if (mode === "sqlite") {
      setDbUrlInput(desktopInfo?.defaultSqliteUrl || "sqlite:///./partstow.db");
    } else {
      const current = dbUrlInput.trim();
      if (detectDatabaseBackend(current) === "mysql") {
        setMysqlParts(parseMysqlDatabaseUrl(current));
      } else {
        setDbUrlInput(buildMysqlDatabaseUrl(mysqlParts));
      }
    }
  };

  const handleSaveDesktopDbConfig = async (targetUrl?: string) => {
    const finalUrl = (targetUrl ?? dbUrlInput).trim();
    if (!finalUrl) {
      setConfigError("请输入有效的标准数据库连接字符串。");
      return;
    }
    if (!isTauriRuntime()) {
      setConfigError("当前为浏览器预览模式；写入系统配置目录并重启仅在 Tauri 桌面应用中生效。");
      return;
    }
    setConfigBusy(true);
    setConfigError("");
    try {
      const existing = await readDesktopServerConfig().catch(() => null);
      const writtenPath = await writeDesktopServerConfig({
        ...(existing?.config ?? {}),
        database: { url: finalUrl },
        auth: existing?.config?.auth ?? { mode: "local" },
      });
      setResolvedConfigPath(writtenPath);
      const nextInfo = await restartDesktopBackend();
      setDesktopInfo(nextInfo);
      await Promise.all([load(), refreshAuth()]);
      pushToast(`已写入 ${writtenPath} 并重启后端连接`, "success");
    } catch (err) {
      setConfigError(formatError(err));
    } finally {
      setConfigBusy(false);
    }
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(""), 2000);
      pushToast("已复制到剪贴板", "success");
    } catch {
      pushToast("请手动选中复制文本", "info");
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateErr("");
    const scopes: ("inventory:read" | "bom:write")[] = [];
    if (scopeRead) scopes.push("inventory:read");
    if (scopeWrite) scopes.push("bom:write");
    if (scopes.length === 0) {
      setCreateErr("请至少选择一个插件权限作用域。");
      return;
    }
    const days = Number(expiresDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      setCreateErr("有效期须为 1 至 365 天。");
      return;
    }
    setCreating(true);
    try {
      const issued = await api.createPluginToken({
        name: name.trim() || "EasyEDA Pro",
        scopes,
        expires_in_days: days,
      });
      setIssuedToken(issued);
      setCreateOpen(false);
      pushToast("已生成插件配对令牌，请立即妥善保存", "success");
      await load();
    } catch (err) {
      setCreateErr(formatError(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (token: TokenView) => {
    try {
      await api.revokePluginToken(token.id);
      pushToast(`已撤销插件令牌「${token.name}」`, "success");
      await load();
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  };

  const serviceOrigin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8765";

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">系统状态与插件配对</h1>
          <p className="page-subtitle">
            查看当前认证模式与操作者身份，签发或撤销 EasyEDA Pro 扩展使用的独立配对令牌
          </p>
        </div>
      </div>

      {/* Auth & Service Status */}
      <section className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">
            <ShieldCheck size={16} />
            当前实例与身份信息
          </h2>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            {isTauriRuntime() ? (
              <Badge tone="teal">本地 Socket IPC · 无开放 TCP 端口</Badge>
            ) : (
              <a href="/docs" target="_blank" rel="noreferrer" className="btn btn-sm">
                <ExternalLink size={13} />
                OpenAPI 接口文档
              </a>
            )}
            {auth.mode !== "local" && (
              <button type="button" className="btn btn-sm btn-danger" onClick={() => void logout()}>
                退出会话
              </button>
            )}
          </div>
        </div>
        <div className="sheet-body">
          <div className="form-grid">
            <div className="field">
              <span className="field-label">认证与运行模式</span>
              <div>
                <Badge tone="teal">{AUTH_MODE_LABELS[auth.mode] ?? auth.mode}</Badge>
              </div>
            </div>
            <div className="field">
              <span className="field-label">当前操作者标识 (记入库存流水)</span>
              <div className="mono" style={{ fontWeight: 600 }}>
                {auth.actor}
              </div>
            </div>
            {isTauriRuntime() ? (
              <>
                <div className="field">
                  <span className="field-label">本地通讯通道</span>
                  <div className="mono" style={{ fontSize: "0.84rem", wordBreak: "break-all" }}>
                    {desktopInfo
                      ? `${desktopInfo.transport} · ${desktopInfo.endpoint}`
                      : "Unix Domain Socket (检测中…)"}
                  </div>
                </div>
                <div className="field">
                  <span className="field-label">本地 SQLite 数据库文件</span>
                  <div className="mono" style={{ fontSize: "0.84rem", wordBreak: "break-all" }}>
                    {desktopInfo?.databasePath ?? "应用数据目录 / partstow.db"}
                  </div>
                </div>
              </>
            ) : (
              <div className="field">
                <span className="field-label">EasyEDA 插件接入地址</span>
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <code className="mono">{serviceOrigin}</code>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => void copyText("origin", serviceOrigin)}
                  >
                    {copiedKey === "origin" ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
              </div>
            )}
            <div className="field">
              <span className="field-label">服务健康检查</span>
              <div>
                {healthOk === null ? (
                  <Badge>检测中…</Badge>
                ) : healthOk ? (
                  <Badge tone="success">/health 正常</Badge>
                ) : (
                  <Badge tone="danger">异常</Badge>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* External Server Config & Database Connection */}
      <section className="sheet" style={{ marginTop: "16px" }}>
        <div className="sheet-header">
          <h2 className="sheet-title">
            <Database size={16} />
            外部配置文件与数据库连接
          </h2>
          <Badge tone={((desktopInfo?.databaseBackend || sysConfig?.database_backend) === "mysql") ? "warning" : "teal"}>
            {((desktopInfo?.databaseBackend || sysConfig?.database_backend) === "mysql")
              ? "MySQL 外部库"
              : "SQLite"}
          </Badge>
        </div>
        <div className="sheet-body">
          <div className="form-grid" style={{ marginBottom: isDesktopShell() ? "14px" : "0" }}>
            <div className="field">
              <span className="field-label">当前配置文件路径</span>
              <div className="mono" style={{ fontSize: "0.84rem", wordBreak: "break-all" }}>
                {resolvedConfigPath || sysConfig?.config_path || "默认运行配置（未挂载外部配置文件，可用 --config 或 PARTSTOW_CONFIG 指定）"}
              </div>
            </div>
            <div className="field">
              <span className="field-label">当前活动数据库连接（密码已脱敏）</span>
              <div className="mono" style={{ fontSize: "0.84rem", wordBreak: "break-all" }}>
                {desktopInfo?.databaseUrlMasked || sysConfig?.database_url_masked || "检测中…"}
              </div>
            </div>
          </div>

          {isDesktopShell() ? (
            <div
              style={{
                borderTop: "1px solid var(--border-subtle)",
                paddingTop: "14px",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <div style={{ display: "flex", gap: "8px" }} role="group" aria-label="数据库引擎选择">
                  <button
                    type="button"
                    id="btn-select-sqlite"
                    className={`btn btn-sm ${dbMode === "sqlite" ? "btn-primary" : ""}`}
                    onClick={() => handleSelectDbMode("sqlite")}
                    disabled={configBusy}
                  >
                    内置 SQLite
                  </button>
                  <button
                    type="button"
                    id="btn-select-mysql"
                    className={`btn btn-sm ${dbMode === "mysql" ? "btn-primary" : ""}`}
                    onClick={() => handleSelectDbMode("mysql")}
                    disabled={configBusy}
                  >
                    外部 MySQL
                  </button>
                </div>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                  保存时会调用 Tauri 系统目录 API 写入当前平台的 <code className="mono">AppConfig/server.json</code>
                </span>
              </div>

              {dbMode === "mysql" && (
                <div className="form-grid">
                  <div className="field">
                    <label className="field-label" htmlFor="mysql-host-input">
                      MySQL 主机
                    </label>
                    <input
                      id="mysql-host-input"
                      className="input mono"
                      value={mysqlParts.host}
                      onChange={(e) => updateMysqlField("host", e.target.value)}
                      placeholder="127.0.0.1"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="mysql-port-input">
                      端口
                    </label>
                    <input
                      id="mysql-port-input"
                      className="input mono"
                      value={mysqlParts.port}
                      onChange={(e) => updateMysqlField("port", e.target.value)}
                      placeholder="3306"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="mysql-db-input">
                      数据库名 (须使用 utf8mb4)
                    </label>
                    <input
                      id="mysql-db-input"
                      className="input mono"
                      value={mysqlParts.database}
                      onChange={(e) => updateMysqlField("database", e.target.value)}
                      placeholder="partstow"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="mysql-user-input">
                      用户名
                    </label>
                    <input
                      id="mysql-user-input"
                      className="input mono"
                      value={mysqlParts.user}
                      onChange={(e) => updateMysqlField("user", e.target.value)}
                      placeholder="partstow"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="mysql-pass-input">
                      密码
                    </label>
                    <input
                      id="mysql-pass-input"
                      type="password"
                      className="input mono"
                      value={mysqlParts.password}
                      onChange={(e) => updateMysqlField("password", e.target.value)}
                      placeholder="自动进行 URL 安全编码"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="mysql-charset-input">
                      字符集
                    </label>
                    <input
                      id="mysql-charset-input"
                      className="input mono"
                      value={mysqlParts.charset}
                      onChange={(e) => updateMysqlField("charset", e.target.value)}
                      placeholder="utf8mb4"
                    />
                  </div>
                </div>
              )}

              <div className="field">
                <label className="field-label" htmlFor="db-url-input">
                  标准数据库连接 URL（支持 <code className="mono">mysql://</code>、<code className="mono">mysql+pymysql://</code> 或 <code className="mono">sqlite:///</code>）
                </label>
                <input
                  id="db-url-input"
                  className="input mono"
                  value={dbUrlInput}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setDbUrlInput(nextVal);
                    const nextBackend = detectDatabaseBackend(nextVal);
                    setDbMode(nextBackend);
                    if (nextBackend === "mysql") {
                      setMysqlParts(parseMysqlDatabaseUrl(nextVal));
                    }
                  }}
                  placeholder="mysql+pymysql://user:password@127.0.0.1:3306/partstow?charset=utf8mb4"
                />
              </div>

              {configError && (
                <div id="db-config-error" className="banner banner-danger" style={{ fontSize: "12.5px" }}>
                  {configError}
                </div>
              )}

              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  id="btn-save-db-config"
                  className="btn btn-primary"
                  disabled={configBusy}
                  onClick={() => void handleSaveDesktopDbConfig()}
                >
                  <RefreshCw size={14} className={configBusy ? "is-spinning" : undefined} />
                  {configBusy ? "正在写入系统配置并重启后端…" : "写入系统目录配置并应用"}
                </button>
                {desktopInfo?.defaultSqliteUrl && dbMode === "mysql" && (
                  <button
                    type="button"
                    id="btn-revert-sqlite"
                    className="btn"
                    disabled={configBusy}
                    onClick={() => {
                      setDbMode("sqlite");
                      setDbUrlInput(desktopInfo.defaultSqliteUrl);
                      void handleSaveDesktopDbConfig(desktopInfo.defaultSqliteUrl);
                    }}
                  >
                    回退至默认 SQLite
                  </button>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* One-time token reveal banner */}
      {issuedToken && (
        <div className="banner banner-success" style={{ marginTop: "16px", flexDirection: "column", gap: "8px" }}>
          <div style={{ fontWeight: 700 }}>
            已签发插件令牌「{issuedToken.name}」— 此完整令牌仅显示一次，关闭或刷新页面后将无法再次查看：
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              width: "100%",
              background: "#fff",
              border: "1px solid #bfe2cb",
              borderRadius: "var(--radius-sm)",
              padding: "8px 12px",
            }}
          >
            <code id="issued-plugin-token-secret" className="mono" style={{ wordBreak: "break-all", fontWeight: 700 }}>
              {issuedToken.token}
            </code>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void copyText("token", issuedToken.token)}
            >
              {copiedKey === "token" ? <Check size={13} /> : <Copy size={13} />}
              复制令牌
            </button>
          </div>
        </div>
      )}

      {/* Plugin Tokens Table */}
      <section className="sheet" style={{ marginTop: "16px" }}>
        <div className="sheet-header">
          <h2 className="sheet-title">
            <KeyRound size={16} />
            EasyEDA Pro 插件配对令牌 ({tokens.length})
          </h2>
          <button
            type="button"
            id="btn-create-plugin-token"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setName("EasyEDA Pro 工作站");
              setScopeRead(true);
              setScopeWrite(true);
              setExpiresDays("90");
              setCreateErr("");
              setCreateOpen(true);
            }}
          >
            <Plus size={14} />
            生成新插件令牌
          </button>
        </div>

        {error && <div className="banner banner-danger" style={{ margin: "12px" }}>{error}</div>}

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>设备 / 扩展名称</th>
                <th>授权作用域</th>
                <th>创建时间</th>
                <th>过期时间</th>
                <th>状态</th>
                <th style={{ textAlign: "right" }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && tokens.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-state">
                    正在加载配对令牌列表…
                  </td>
                </tr>
              ) : tokens.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-state">
                    尚未签发 EasyEDA Pro 插件令牌。点击右上角「生成新插件令牌」即可完成配对。
                  </td>
                </tr>
              ) : (
                tokens.map((t) => {
                  const expired = new Date(t.expires_at).getTime() <= Date.now();
                  return (
                    <tr key={t.id}>
                      <td className="mono">#{t.id}</td>
                      <td style={{ fontWeight: 600 }}>{t.name}</td>
                      <td>
                        <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                          {t.scopes.map((s) => (
                            <Badge key={s} tone="info">
                              {s}
                            </Badge>
                          ))}
                        </div>
                      </td>
                      <td className="mono">{formatDateTime(t.created_at)}</td>
                      <td className="mono">{formatDateTime(t.expires_at)}</td>
                      <td>
                        {t.revoked ? (
                          <Badge tone="danger">已撤销</Badge>
                        ) : expired ? (
                          <Badge tone="warning">已过期</Badge>
                        ) : (
                          <Badge tone="success">有效</Badge>
                        )}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {!t.revoked && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => void handleRevoke(t)}
                          >
                            <Trash2 size={13} />
                            撤销令牌
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="签发 EasyEDA Pro 插件配对令牌"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateOpen(false)} disabled={creating}>
              取消
            </button>
            <button type="submit" form="create-token-form" className="btn btn-primary" disabled={creating}>
              {creating ? "生成中…" : "确认签发"}
            </button>
          </>
        }
      >
        <form id="create-token-form" onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {createErr && <div className="banner banner-danger">{createErr}</div>}
          <label className="field">
            <span className="field-label">令牌备注名称 *</span>
            <input
              id="plugin-token-name-input"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>
          <div className="field">
            <span className="field-label">最小权限作用域</span>
            <label className="check-label">
              <input type="checkbox" checked={scopeRead} onChange={(e) => setScopeRead(e.target.checked)} />
              <span>
                <code className="mono">inventory:read</code> — 读取项目列表、版本、开放批次与测算库存缺口
              </span>
            </label>
            <label className="check-label">
              <input type="checkbox" checked={scopeWrite} onChange={(e) => setScopeWrite(e.target.checked)} />
              <span>
                <code className="mono">bom:write</code> — 从原理图同步单板 BOM 快照到指定项目版本
              </span>
            </label>
          </div>
          <label className="field">
            <span className="field-label">有效天数 (1–365 天)</span>
            <input
              type="number"
              min={1}
              max={365}
              className="input mono"
              value={expiresDays}
              onChange={(e) => setExpiresDays(e.target.value)}
              required
            />
          </label>
        </form>
      </Modal>
    </div>
  );
}
