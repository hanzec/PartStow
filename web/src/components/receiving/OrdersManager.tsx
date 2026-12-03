import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, FileSpreadsheet, Search, Upload } from "lucide-react";
import { api, ApiError, createIdempotencyKey, formatError } from "../../api/client";
import type { OrderImportOut, OrderLineOut, OrderSummary } from "../../api/types";
import { decodeBase64Preview, fileToBase64, formatDateTime } from "../../utils/format";
import { Badge } from "../Badge";
import { useToast } from "../ToastContext";

const ORDER_FIELD_LABELS: Record<string, string> = {
  order_number: "订单编号",
  source_line: "行号 / 明细标识",
  sku: "立创商品编号 *",
  quantity: "订购数量 *",
  unit_price: "成交单价",
  line_total: "行实付金额",
  name: "商品名称",
  model: "规格型号",
  package: "封装",
  currency: "币种",
};

export function OrdersManager({ defaultOpenImport = false }: { defaultOpenImport?: boolean }) {
  const { pushToast } = useToast();
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [searchNumber, setSearchNumber] = useState("");
  const [loading, setLoading] = useState(true);
  const [showImporter, setShowImporter] = useState(defaultOpenImport);

  // CSV Import state
  const [sourceMode, setSourceMode] = useState<"file" | "text">("file");
  const [fileName, setFileName] = useState("");
  const [csvBase64, setCsvBase64] = useState<string | null>(null);
  const [csvText, setCsvText] = useState("");
  const [encoding, setEncoding] = useState<"utf-8-sig" | "utf-8" | "gb18030">("utf-8-sig");
  const [supplier, setSupplier] = useState("立创商城");
  const [fallbackOrderNumber, setFallbackOrderNumber] = useState("");
  const [headerRow, setHeaderRow] = useState(1);
  const [discoveredHeaders, setDiscoveredHeaders] = useState<string[]>([]);
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [lineMatches, setLineMatches] = useState<Record<number, number>>({});
  const [existingLinesByOrder, setExistingLinesByOrder] = useState<Record<string, OrderLineOut[]>>({});

  const [preview, setPreview] = useState<OrderImportOut | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewBusy, setPreviewBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [importKey, setImportKey] = useState(createIdempotencyKey());
  const [confirmedOrders, setConfirmedOrders] = useState<number[]>([]);

  useEffect(() => {
    if (defaultOpenImport) setShowImporter(true);
  }, [defaultOpenImport]);

  const loadOrders = useCallback(async (num: string) => {
    setLoading(true);
    try {
      setOrders(await api.listOrders({ number: num.trim() || undefined }));
    } catch (err) {
      pushToast(formatError(err), "error");
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    const t = window.setTimeout(() => void loadOrders(searchNumber), 150);
    return () => window.clearTimeout(t);
  }, [searchNumber, loadOrders]);

  const rawLinesPreview = useMemo(() => {
    const text = sourceMode === "file" && csvBase64 ? decodeBase64Preview(csvBase64, encoding) : csvText;
    if (!text) return [];
    return text.split(/\r?\n/).slice(0, 8);
  }, [sourceMode, csvBase64, csvText, encoding]);

  const buildPayload = () => {
    const cleanColumns: Record<string, string> = {};
    for (const [k, v] of Object.entries(columns)) {
      if (v) cleanColumns[k] = v;
    }
    const cleanMatches: Record<string, number> = {};
    for (const [row, lineId] of Object.entries(lineMatches)) {
      if (lineId) cleanMatches[row] = lineId;
    }
    return {
      csv_text: sourceMode === "text" ? csvText : null,
      csv_base64: sourceMode === "file" ? csvBase64 : null,
      encoding,
      supplier: supplier.trim() || "立创商城",
      order_number: fallbackOrderNumber.trim(),
      header_row: headerRow,
      columns: cleanColumns,
      line_matches: cleanMatches,
    };
  };

  const loadAmbiguousOrderLines = async (orderNumbers: string[]) => {
    if (orderNumbers.length === 0) return;
    const next: Record<string, OrderLineOut[]> = { ...existingLinesByOrder };
    for (const num of orderNumbers) {
      if (!num || next[num]) continue;
      try {
        const list = await api.listOrders({ number: num, limit: 20 });
        const exact = list.find((o) => o.number === num);
        if (exact) {
          const detail = await api.getOrder(exact.id);
          next[num] = detail.lines;
        }
      } catch {
        // ignore lookup failure
      }
    }
    setExistingLinesByOrder(next);
  };

  const runPreview = async () => {
    setPreviewError("");
    setConfirmedOrders([]);
    if (sourceMode === "file" && !csvBase64) {
      setPreviewError("请先选择一个商城订单 CSV 文件。");
      return;
    }
    if (sourceMode === "text" && !csvText.trim()) {
      setPreviewError("请粘贴订单 CSV 内容。");
      return;
    }
    setPreviewBusy(true);
    try {
      const out = await api.previewOrderImport(buildPayload());
      setPreview(out);
      setDiscoveredHeaders(out.headers);
      if (out.columns && Object.keys(columns).length === 0) {
        setColumns(out.columns);
      }
      setImportKey(createIdempotencyKey());
      const ambiguousNums = Array.from(
        new Set(
          out.rows
            .filter((r) => r.status === "pending" && r.order_number && /existing order line/i.test(r.message || ""))
            .map((r) => r.order_number as string),
        ),
      );
      await loadAmbiguousOrderLines(ambiguousNums);
    } catch (err) {
      setPreview(null);
      if (err instanceof ApiError && err.detail && typeof err.detail === "object") {
        const obj = err.detail as { headers?: string[] };
        if (Array.isArray(obj.headers)) {
          setDiscoveredHeaders(obj.headers);
        }
      }
      setPreviewError(formatError(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  const confirmImport = async () => {
    setConfirmBusy(true);
    setPreviewError("");
    try {
      const out = await api.confirmOrderImport(buildPayload(), importKey);
      setPreview(out);
      setConfirmedOrders(out.order_ids);
      pushToast(
        out.already_imported
          ? "该订单文件已导入过，未重复入账"
          : `导入成功：新增 ${out.created} 行，更新 ${out.updated} 行`,
        "success",
      );
      await loadOrders(searchNumber);
    } catch (err) {
      setPreviewError(formatError(err));
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      <section className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">
            <FileSpreadsheet size={16} />
            立创商城订单 CSV 导入
          </h2>
          <button
            type="button"
            id="btn-toggle-order-import"
            className="btn btn-sm"
            onClick={() => setShowImporter((v) => !v)}
          >
            {showImporter ? "收起导入面板" : "展开导入面板"}
          </button>
        </div>

        {showImporter && (
          <div className="sheet-body" style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                className={`btn btn-sm ${sourceMode === "file" ? "btn-primary" : ""}`}
                onClick={() => setSourceMode("file")}
              >
                <Upload size={13} />
                上传 CSV 文件
              </button>
              <button
                type="button"
                className={`btn btn-sm ${sourceMode === "text" ? "btn-primary" : ""}`}
                onClick={() => setSourceMode("text")}
              >
                直接粘贴 CSV 文本
              </button>
            </div>

            {sourceMode === "file" ? (
              <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                <label className="btn">
                  <Upload size={14} />
                  {fileName ? `已选文件：${fileName}` : "选择订单 .csv 文件"}
                  <input
                    id="order-csv-file"
                    type="file"
                    accept=".csv,text/csv"
                    style={{ display: "none" }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      setFileName(f.name);
                      setCsvBase64(await fileToBase64(f));
                      setPreview(null);
                      setDiscoveredHeaders([]);
                      setColumns({});
                      setLineMatches({});
                    }}
                  />
                </label>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                  如果下方文本预览出现乱码，请切换编码（UTF-8 / GB18030）
                </span>
              </div>
            ) : (
              <label className="field">
                <span className="field-label">粘贴订单 CSV 内容</span>
                <textarea
                  id="order-csv-textarea"
                  className="textarea mono"
                  rows={5}
                  value={csvText}
                  onChange={(e) => {
                    setCsvText(e.target.value);
                    setPreview(null);
                  }}
                  placeholder={"订单编号,行号,立创商品编号,订购数量,成交单价\nSO202601,1,C25804,100,0.015"}
                />
              </label>
            )}

            <div className="form-grid">
              <label className="field">
                <span className="field-label">文件编码</span>
                <select
                  id="order-csv-encoding"
                  className="select"
                  value={encoding}
                  onChange={(e) => setEncoding(e.target.value as "utf-8-sig" | "utf-8" | "gb18030")}
                >
                  <option value="utf-8-sig">UTF-8 (含 BOM)</option>
                  <option value="utf-8">UTF-8</option>
                  <option value="gb18030">GB18030 / GBK (中文商城导出)</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">表头所在行号 *</span>
                <input
                  id="order-header-row"
                  type="number"
                  min={1}
                  max={100}
                  className="input mono"
                  value={headerRow}
                  onChange={(e) => setHeaderRow(Math.max(1, Number(e.target.value) || 1))}
                />
              </label>
              <label className="field">
                <span className="field-label">供应商 *</span>
                <input
                  id="order-supplier-input"
                  className="input"
                  value={supplier}
                  onChange={(e) => setSupplier(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">默认订单号（CSV 缺此列时补充）</span>
                <input
                  id="order-fallback-number"
                  className="input mono"
                  value={fallbackOrderNumber}
                  onChange={(e) => setFallbackOrderNumber(e.target.value)}
                  placeholder="例如 SO-20261202"
                />
              </label>
            </div>

            {/* Raw Lines Preview so user can visually pick header row & encoding */}
            {rawLinesPreview.length > 0 && (
              <div style={{ background: "var(--bg-recessed)", borderRadius: "var(--radius-sm)", padding: "10px", fontSize: "12px" }}>
                <div style={{ fontWeight: 600, marginBottom: "4px" }}>前 {rawLinesPreview.length} 行原始预览（点击行号可设为表头行）：</div>
                {rawLinesPreview.map((line, i) => (
                  <div
                    key={i}
                    style={{
                      display: "flex",
                      gap: "8px",
                      padding: "2px 4px",
                      background: headerRow === i + 1 ? "var(--accent-primary-soft)" : "transparent",
                      borderRadius: "3px",
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: "0 5px", fontSize: "11px" }}
                      onClick={() => setHeaderRow(i + 1)}
                    >
                      第 {i + 1} 行
                    </button>
                    <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {line}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* Column mapping if headers discovered */}
            {discoveredHeaders.length > 0 && (
              <div style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)", padding: "12px" }}>
                <div style={{ fontWeight: 600, fontSize: "13px", marginBottom: "8px" }}>
                  列映射核对（未指定的列将由服务端按立创常见表头自动匹配）
                </div>
                <div className="form-grid">
                  {Object.entries(ORDER_FIELD_LABELS).map(([field, label]) => (
                    <label key={field} className="field">
                      <span className="field-label">{label}</span>
                      <select
                        className="select input-sm"
                        value={columns[field] ?? ""}
                        onChange={(e) => setColumns((prev) => ({ ...prev, [field]: e.target.value }))}
                      >
                        <option value="">（自动识别 / 不映射）</option>
                        {discoveredHeaders.map((h) => (
                          <option key={h} value={h}>
                            {h}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {previewError && <div className="banner banner-danger">{previewError}</div>}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                id="btn-preview-order-import"
                className="btn btn-primary"
                disabled={previewBusy}
                onClick={() => void runPreview()}
              >
                {previewBusy ? "解析预览中…" : "预览并校验列映射"}
              </button>
              {preview && (
                <button
                  type="button"
                  id="btn-confirm-order-import"
                  className="btn btn-primary"
                  disabled={confirmBusy || preview.pending > 0 || preview.already_imported}
                  onClick={() => void confirmImport()}
                >
                  {confirmBusy ? "正在导入…" : "确认导入订单"}
                </button>
              )}
            </div>

            {confirmedOrders.length > 0 && (
              <div className="banner banner-success">
                <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <CheckCircle2 size={16} />
                  订单已确认导入！可直接前往核对收货：
                </span>
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  {confirmedOrders.map((oid) => (
                    <Link key={oid} to={`/orders/${oid}`} className="btn btn-sm">
                      打开订单 #{oid}
                    </Link>
                  ))}
                </div>
              </div>
            )}

            {preview && (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                  {preview.already_imported && <Badge tone="info">此文件已导入过</Badge>}
                  <Badge tone="success">新增 {preview.created} 行</Badge>
                  <Badge tone="teal">更新 {preview.updated} 行</Badge>
                  <Badge>重复 {preview.duplicate} 行</Badge>
                  <Badge tone={preview.pending > 0 ? "danger" : "neutral"}>待处理错误 {preview.pending} 行</Badge>
                  {typeof preview.needs_price === "number" && preview.needs_price > 0 && (
                    <Badge tone="warning">待补价 {preview.needs_price} 行（收货前需补齐）</Badge>
                  )}
                </div>

                {preview.rows.length > 0 && (
                  <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>行号</th>
                          <th>状态</th>
                          <th>订单号</th>
                          <th>行标识</th>
                          <th>C 编号</th>
                          <th className="num">订购数量</th>
                          <th className="num">单价 / 行实付</th>
                          <th>核对提示 / 手动匹配</th>
                        </tr>
                      </thead>
                      <tbody>
                        {preview.rows.map((r) => {
                          const existingLines = r.order_number ? existingLinesByOrder[r.order_number] ?? [] : [];
                          const matchingExisting = existingLines.filter((l) => l.sku === r.sku);
                          return (
                            <tr
                              key={r.row}
                              className={r.status === "pending" ? "row-danger" : r.needs_price ? "row-warn" : ""}
                            >
                              <td className="mono">{r.row}</td>
                              <td>
                                <Badge
                                  tone={
                                    r.status === "created"
                                      ? "success"
                                      : r.status === "updated"
                                        ? "teal"
                                        : r.status === "pending"
                                          ? "danger"
                                          : "neutral"
                                  }
                                >
                                  {r.status === "created"
                                    ? "新增"
                                    : r.status === "updated"
                                      ? "更新"
                                      : r.status === "duplicate"
                                        ? "重复"
                                        : "待处理"}
                                </Badge>
                              </td>
                              <td className="mono">{r.order_number || "—"}</td>
                              <td className="mono">{r.source_key || "—"}</td>
                              <td className="mono">{r.sku || "—"}</td>
                              <td className="num">{r.quantity ?? "—"}</td>
                              <td className="num">
                                {r.needs_price ? (
                                  <Badge tone="warning">待补价</Badge>
                                ) : r.line_total ? (
                                  `总额 ¥${r.line_total}`
                                ) : r.unit_price ? (
                                  `单价 ¥${r.unit_price}`
                                ) : (
                                  "—"
                                )}
                              </td>
                              <td>
                                {r.message && (
                                  <div style={{ color: "var(--status-danger)", fontSize: "12.5px" }}>{r.message}</div>
                                )}
                                {r.status === "pending" && matchingExisting.length > 0 && (
                                  <select
                                    className="select input-sm"
                                    style={{ marginTop: "4px" }}
                                    value={lineMatches[r.row] ?? ""}
                                    onChange={(e) =>
                                      setLineMatches((prev) => ({
                                        ...prev,
                                        [r.row]: Number(e.target.value),
                                      }))
                                    }
                                  >
                                    <option value="">显式关联到既有订单行…</option>
                                    {matchingExisting.map((el) => (
                                      <option key={el.id} value={el.id}>
                                        原行 #{el.id} ({el.source_line || "无行号"}) · 订 {el.ordered} / 已收 {el.received}
                                      </option>
                                    ))}
                                  </select>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Existing Purchase Orders Table */}
      <section className="sheet">
        <div className="toolbar">
          <div className="toolbar-group">
            <h2 className="sheet-title">采购订单列表</h2>
            <div className="input-with-icon" style={{ width: "260px" }}>
              <Search size={14} />
              <input
                id="orders-search"
                className="input input-sm mono"
                value={searchNumber}
                onChange={(e) => setSearchNumber(e.target.value)}
                placeholder="按订单号搜索…"
              />
            </div>
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>订单号</th>
                <th>供应商</th>
                <th>导入时间</th>
                <th style={{ textAlign: "right" }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && orders.length === 0 ? (
                <tr>
                  <td colSpan={5} className="empty-state">
                    正在加载订单列表…
                  </td>
                </tr>
              ) : orders.length === 0 ? (
                <tr>
                  <td colSpan={5} className="empty-state">
                    暂无采购订单，请先在上方导入立创商城订单 CSV。
                  </td>
                </tr>
              ) : (
                orders.map((ord) => (
                  <tr key={ord.id}>
                    <td className="mono">{ord.id}</td>
                    <td>
                      <Link to={`/orders/${ord.id}`} className="mono" style={{ fontWeight: 700 }}>
                        {ord.number}
                      </Link>
                    </td>
                    <td>{ord.supplier}</td>
                    <td className="mono">{formatDateTime(ord.created_at)}</td>
                    <td style={{ textAlign: "right" }}>
                      <Link to={`/orders/${ord.id}`} className="btn btn-sm">
                        核对订单行与收货
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
