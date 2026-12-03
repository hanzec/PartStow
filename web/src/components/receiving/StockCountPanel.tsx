import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Search, SlidersHorizontal } from "lucide-react";
import { api, ApiError, createIdempotencyKey, formatError } from "../../api/client";
import type { CountConflictReservation, PartView } from "../../api/types";
import { formatMoney } from "../../utils/format";
import { Badge } from "../Badge";
import { useToast } from "../ToastContext";

export function StockCountPanel() {
  const { pushToast } = useToast();
  const [search, setSearch] = useState("");
  const [parts, setParts] = useState<PartView[]>([]);
  const [selected, setSelected] = useState<PartView | null>(null);

  const [actualQty, setActualQty] = useState("");
  const [reason, setReason] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  const [idemKey, setIdemKey] = useState(createIdempotencyKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflicts, setConflicts] = useState<CountConflictReservation[]>([]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void api
        .listParts({ q: search })
        .then(setParts)
        .catch(() => undefined);
    }, 150);
    return () => window.clearTimeout(t);
  }, [search]);

  const choosePart = (part: PartView) => {
    setSelected(part);
    setActualQty(String(part.quantity));
    setReason("");
    setUnitPrice(part.latest_price || part.average_cost || "");
    setIdemKey(createIdempotencyKey());
    setError("");
    setConflicts([]);
  };

  const parsedQty = Number(actualQty);
  const isGain = selected !== null && Number.isInteger(parsedQty) && parsedQty > selected.quantity;
  const delta = selected !== null && Number.isInteger(parsedQty) ? parsedQty - selected.quantity : 0;

  const submitCount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setError("");
    setConflicts([]);
    if (!Number.isInteger(parsedQty) || parsedQty < 0) {
      setError("实点数量须为非负整数。");
      return;
    }
    if (!reason.trim()) {
      setError("请填写盘点原因。");
      return;
    }
    if (isGain && !unitPrice.trim()) {
      setError("盘盈须确认入账单价。");
      return;
    }

    setBusy(true);
    try {
      const res = await api.countPart(
        selected.id,
        {
          quantity: parsedQty,
          reason: reason.trim(),
          unit_price: isGain ? unitPrice.trim() : null,
        },
        idemKey,
      );
      setSelected(res.part);
      setParts((prev) => prev.map((p) => (p.id === res.part.id ? res.part : p)));
      setReason("");
      setIdemKey(createIdempotencyKey());
      pushToast(`已完成 ${res.part.sku} 盘点，实存更新为 ${res.part.quantity} 颗`, "success");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.detail && typeof err.detail === "object") {
        const obj = err.detail as { message?: string; reservations?: CountConflictReservation[] };
        if (Array.isArray(obj.reservations)) {
          setConflicts(obj.reservations);
          setError(obj.message || "实点数低于已预留量，须先处理受影响批次。");
          return;
        }
      }
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="split-grid">
      <section className="sheet">
        <div className="toolbar">
          <div className="input-with-icon" style={{ width: "100%" }}>
            <Search size={14} />
            <input
              id="count-part-search"
              className="input input-sm"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索 C 编号、型号、名称选择要盘点的元件…"
            />
          </div>
        </div>
        <div className="table-wrap" style={{ maxHeight: "460px", overflowY: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>C 编号</th>
                <th>名称 / 型号</th>
                <th className="num">实存</th>
                <th className="num">预留</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {parts.length === 0 ? (
                <tr>
                  <td colSpan={5} className="empty-state">
                    没有匹配的元件。
                  </td>
                </tr>
              ) : (
                parts.map((p) => (
                  <tr key={p.id} style={selected?.id === p.id ? { background: "var(--accent-primary-soft)" } : undefined}>
                    <td className="mono">{p.sku}</td>
                    <td>
                      <div>{p.name || "—"}</div>
                      <div className="mono" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                        {p.model}
                      </div>
                    </td>
                    <td className="num">{p.quantity}</td>
                    <td className="num">{p.reserved}</td>
                    <td style={{ textAlign: "right" }}>
                      <button type="button" className="btn btn-sm" onClick={() => choosePart(p)}>
                        选择
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">
            <SlidersHorizontal size={16} />
            {selected ? `库存盘点 · ${selected.sku}` : "请选择待盘点元件"}
          </h2>
        </div>
        <div className="sheet-body">
          {!selected ? (
            <div className="empty-state">从左侧列表中选择一个元件，录入实点数量并记录盘盈/盘亏原因。</div>
          ) : (
            <form onSubmit={submitCount} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div className="banner">
                <div>
                  <span className="sku-chip">{selected.sku}</span>{" "}
                  <strong>{selected.name || selected.model}</strong>
                  <div style={{ fontSize: "12px", color: "var(--ink-secondary)", marginTop: "4px" }}>
                    账面实存 <strong className="mono">{selected.quantity}</strong> · 已预留{" "}
                    <strong className="mono">{selected.reserved}</strong> · 均价 {formatMoney(selected.average_cost)}
                  </div>
                </div>
                {Number.isInteger(parsedQty) && (
                  <Badge tone={delta > 0 ? "success" : delta < 0 ? "danger" : "neutral"}>
                    {delta > 0 ? `盘盈 +${delta}` : delta < 0 ? `盘亏 ${delta}` : "无差异"}
                  </Badge>
                )}
              </div>

              {error && <div className="banner banner-danger">{error}</div>}

              {conflicts.length > 0 && (
                <div className="banner banner-warning" style={{ flexDirection: "column", gap: "8px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700 }}>
                    <AlertTriangle size={15} />
                    受影响预留（请先处理后再确认盘点）：
                  </div>
                  {conflicts.map((c) => (
                    <div
                      key={c.batch_id}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        width: "100%",
                        background: "#fff",
                        padding: "6px 10px",
                        borderRadius: "4px",
                      }}
                    >
                      <span className="mono" style={{ fontSize: "12px" }}>
                        项目 #{c.project_id} / 版本 #{c.version_id} / 批次 #{c.batch_id}（预留 {c.quantity} 颗）
                      </span>
                      <Link to={`/batches/${c.batch_id}`} className="btn btn-sm">
                        处理预留
                      </Link>
                    </div>
                  ))}
                </div>
              )}

              <div className="form-grid">
                <label className="field">
                  <span className="field-label">实点数量 (颗) *</span>
                  <input
                    id="panel-count-qty"
                    type="number"
                    min={0}
                    step={1}
                    className="input mono"
                    value={actualQty}
                    onChange={(e) => {
                      setActualQty(e.target.value);
                      setIdemKey(createIdempotencyKey());
                    }}
                    required
                  />
                </label>
                {isGain && (
                  <label className="field">
                    <span className="field-label">盘盈单价 (元) *</span>
                    <input
                      id="panel-count-price"
                      className="input mono"
                      value={unitPrice}
                      onChange={(e) => {
                        setUnitPrice(e.target.value);
                        setIdemKey(createIdempotencyKey());
                      }}
                      placeholder="例如 0.20"
                      required
                    />
                  </label>
                )}
              </div>

              <label className="field">
                <span className="field-label">盘点原因 *</span>
                <input
                  id="panel-count-reason"
                  className="input"
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value);
                    setIdemKey(createIdempotencyKey());
                  }}
                  placeholder="例如 实点核对 / 丢失报损"
                  required
                />
              </label>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="submit" id="btn-submit-stock-count" className="btn btn-primary" disabled={busy}>
                  {busy ? "提交中…" : "确认盘点结果"}
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}
