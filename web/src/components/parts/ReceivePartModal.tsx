import { useEffect, useState } from "react";
import { api, createIdempotencyKey, formatError } from "../../api/client";
import type { PartView, StockResult } from "../../api/types";
import { Modal } from "../Modal";
import { useToast } from "../ToastContext";

interface ReceivePartModalProps {
  open: boolean;
  onClose: () => void;
  part: PartView | null;
  defaultKind?: "receipt" | "opening";
  onReceived: (result: StockResult) => void;
}

export function ReceivePartModal({
  open,
  onClose,
  part,
  defaultKind = "receipt",
  onReceived,
}: ReceivePartModalProps) {
  const { pushToast } = useToast();
  const [kind, setKind] = useState<"receipt" | "opening">(defaultKind);
  const [quantity, setQuantity] = useState("10");
  const [priceMode, setPriceMode] = useState<"unit_price" | "amount">("unit_price");
  const [priceInput, setPriceInput] = useState("");
  const [supplier, setSupplier] = useState("立创商城");
  const [source, setSource] = useState("");
  const [receivedOn, setReceivedOn] = useState("");
  const [idemKey, setIdemKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setKind(defaultKind);
    setQuantity("10");
    setPriceMode("unit_price");
    setPriceInput("");
    setSupplier(defaultKind === "opening" ? "期初盘点" : "立创商城");
    setSource(defaultKind === "opening" ? "期初库存建档" : "");
    setReceivedOn("");
    setIdemKey(createIdempotencyKey());
    setError("");
  }, [open, defaultKind, part?.id]);

  // Regenerate idempotency key when payload changes so retry reuses key only on identical payload
  const updateField = (fn: () => void) => {
    fn();
    setIdemKey(createIdempotencyKey());
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!part) return;
    setError("");
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      setError("数量须为正整数。");
      return;
    }
    if (!priceInput.trim()) {
      setError("请填写成交单价或实付金额（免费样品请填 0）。");
      return;
    }
    const effectivePriceMode = kind === "opening" ? "unit_price" : priceMode;

    setSubmitting(true);
    try {
      const res = await api.receivePart(
        part.id,
        {
          kind,
          quantity: qty,
          unit_price: effectivePriceMode === "unit_price" ? priceInput.trim() : null,
          amount: effectivePriceMode === "amount" ? priceInput.trim() : null,
          supplier: supplier.trim(),
          source: source.trim(),
          received_on: receivedOn || null,
        },
        idemKey,
      );
      pushToast(`已入库 ${part.sku} +${qty} 颗`, "success");
      onReceived(res);
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={part ? `手工入库 / 期初建档 · ${part.sku}` : "手工入库"}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button type="submit" form="receive-part-form" className="btn btn-primary" disabled={submitting}>
            {submitting ? "记账中…" : "确认入账"}
          </button>
        </>
      }
    >
      <form id="receive-part-form" onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {error && <div className="banner banner-danger">{error}</div>}
        {part && (
          <div className="banner">
            <div>
              <strong>{part.name || part.sku}</strong>{" "}
              {part.model && <span className="mono">{part.model}</span>}
              <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                当前实存 {part.quantity} · 可用 {part.available} · 账面金额 ¥{part.amount}
              </div>
            </div>
          </div>
        )}

        <div className="form-grid">
          <label className="field">
            <span className="field-label">入账类型</span>
            <select
              id="receive-kind-select"
              className="select"
              value={kind}
              onChange={(e) => {
                const next = e.target.value as "receipt" | "opening";
                updateField(() => {
                  setKind(next);
                  if (next === "opening") {
                    setPriceMode("unit_price");
                    if (!source) setSource("期初库存建档");
                  }
                });
              }}
            >
              <option value="receipt">采购收货 (更新最新进价)</option>
              <option value="opening">期初建档 (旧库存按实点入账)</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">实收数量 (颗) *</span>
            <input
              id="receive-qty-input"
              type="number"
              min={1}
              step={1}
              className="input mono"
              value={quantity}
              onChange={(e) => updateField(() => setQuantity(e.target.value))}
              required
            />
          </label>
        </div>

        <div className="form-grid">
          <label className="field">
            <span className="field-label">计价方式</span>
            <select
              className="select"
              value={kind === "opening" ? "unit_price" : priceMode}
              disabled={kind === "opening"}
              onChange={(e) => updateField(() => setPriceMode(e.target.value as "unit_price" | "amount"))}
            >
              <option value="unit_price">按成交单价 (CNY / 颗)</option>
              <option value="amount">按本笔实付总额 (CNY)</option>
            </select>
            {kind === "opening" && <span className="field-hint">期初建档须按单价录入</span>}
          </label>
          <label className="field">
            <span className="field-label">
              {kind === "opening" || priceMode === "unit_price" ? "单价 (元，最多 6 位小数) *" : "实付金额 (元) *"}
            </span>
            <input
              id="receive-price-input"
              className="input mono"
              value={priceInput}
              onChange={(e) => updateField(() => setPriceInput(e.target.value))}
              placeholder="例如 0.015，免费填 0"
              required
            />
          </label>
        </div>

        <div className="form-grid">
          <label className="field">
            <span className="field-label">供应商</span>
            <input
              className="input"
              value={supplier}
              onChange={(e) => updateField(() => setSupplier(e.target.value))}
              placeholder="例如 立创商城"
            />
          </label>
          <label className="field">
            <span className="field-label">来源单据 / 备注</span>
            <input
              className="input"
              value={source}
              onChange={(e) => updateField(() => setSource(e.target.value))}
              placeholder="例如 采购单 001 / 旧料盘点"
            />
          </label>
        </div>

        <label className="field">
          <span className="field-label">入库日期 (可选，默认今天)</span>
          <input
            type="date"
            className="input"
            value={receivedOn}
            onChange={(e) => updateField(() => setReceivedOn(e.target.value))}
          />
        </label>
      </form>
    </Modal>
  );
}
