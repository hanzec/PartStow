import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle } from "lucide-react";
import { api, ApiError, createIdempotencyKey, formatError } from "../../api/client";
import type { CountConflictReservation, PartView, StockResult } from "../../api/types";
import { Modal } from "../Modal";
import { useToast } from "../ToastContext";

interface StockCountModalProps {
  open: boolean;
  onClose: () => void;
  part: PartView | null;
  onCounted: (result: StockResult) => void;
}

export function StockCountModal({ open, onClose, part, onCounted }: StockCountModalProps) {
  const { pushToast } = useToast();
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  const [idemKey, setIdemKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [conflicts, setConflicts] = useState<CountConflictReservation[]>([]);

  useEffect(() => {
    if (!open || !part) return;
    setQuantity(String(part.quantity));
    setReason("");
    setUnitPrice(part.latest_price || part.average_cost || "");
    setIdemKey(createIdempotencyKey());
    setError("");
    setConflicts([]);
  }, [open, part]);

  const parsedQty = Number(quantity);
  const isGain = part !== null && Number.isInteger(parsedQty) && parsedQty > part.quantity;
  const delta = part !== null && Number.isInteger(parsedQty) ? parsedQty - part.quantity : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!part) return;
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
      setError("盘盈须确认入账单价（元）。");
      return;
    }

    setSubmitting(true);
    try {
      const result = await api.countPart(
        part.id,
        {
          quantity: parsedQty,
          reason: reason.trim(),
          unit_price: isGain ? unitPrice.trim() : null,
        },
        idemKey,
      );
      pushToast(`已完成 ${part.sku} 盘点，当前实存 ${result.part.quantity} 颗`, "success");
      onCounted(result);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.detail && typeof err.detail === "object") {
        const detailObj = err.detail as { message?: string; reservations?: CountConflictReservation[] };
        if (Array.isArray(detailObj.reservations)) {
          setConflicts(detailObj.reservations);
          setError(detailObj.message || "实点数低于已预留量，请先处理受影响批次。");
          return;
        }
      }
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={part ? `库存盘点 · ${part.sku}` : "库存盘点"}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button type="submit" form="stock-count-form" className="btn btn-primary" disabled={submitting}>
            {submitting ? "提交中…" : "确认盘点"}
          </button>
        </>
      }
    >
      <form id="stock-count-form" onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {part && (
          <div className="banner">
            <div>
              账面实存 <strong className="mono">{part.quantity}</strong> 颗 · 已预留{" "}
              <strong className="mono">{part.reserved}</strong> 颗 · 可用{" "}
              <strong className="mono">{part.available}</strong> 颗
            </div>
            {Number.isInteger(parsedQty) && (
              <span className={`badge ${delta > 0 ? "badge-success" : delta < 0 ? "badge-danger" : ""}`}>
                {delta > 0 ? `盘盈 +${delta}` : delta < 0 ? `盘亏 ${delta}` : "无差异"}
              </span>
            )}
          </div>
        )}

        {error && <div className="banner banner-danger">{error}</div>}

        {conflicts.length > 0 && (
          <div className="banner banner-warning" style={{ flexDirection: "column", gap: "8px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700 }}>
              <AlertTriangle size={16} />
              受影响的制作批次预留（请先调整或释放以下预留后再盘点）
            </div>
            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
              {conflicts.map((item) => (
                <div
                  key={item.batch_id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    background: "#fff",
                    padding: "6px 10px",
                    borderRadius: "4px",
                    border: "1px solid #ebd0b3",
                  }}
                >
                  <span className="mono" style={{ fontSize: "12.5px" }}>
                    项目 #{item.project_id} · 版本 #{item.version_id} · 批次 #{item.batch_id}（已预留 {item.quantity} 颗）
                  </span>
                  <Link
                    to={`/batches/${item.batch_id}`}
                    className="btn btn-sm"
                    onClick={onClose}
                  >
                    去处理预留
                  </Link>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="form-grid">
          <label className="field">
            <span className="field-label">实点数量 (颗) *</span>
            <input
              id="count-qty-input"
              type="number"
              min={0}
              step={1}
              className="input mono"
              value={quantity}
              onChange={(e) => {
                setQuantity(e.target.value);
                setIdemKey(createIdempotencyKey());
              }}
              required
            />
          </label>
          {isGain && (
            <label className="field">
              <span className="field-label">盘盈计价单价 (元) *</span>
              <input
                id="count-price-input"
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
            id="count-reason-input"
            className="input"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setIdemKey(createIdempotencyKey());
            }}
            placeholder="例如 季度抽盘 / 料袋损耗核销 / 散料归位"
            required
          />
        </label>
      </form>
    </Modal>
  );
}
