import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, CheckSquare } from "lucide-react";
import { api, createIdempotencyKey, formatError } from "../api/client";
import type { OrderDetail, ReceiptItem } from "../api/types";
import { formatDateTime, formatMoney } from "../utils/format";
import { Badge } from "../components/Badge";
import { useToast } from "../components/ToastContext";

interface LineDraft {
  checked: boolean;
  quantity: string;
  unitPrice: string;
  confirmZeroPrice: boolean;
}

export function OrderDetailPage() {
  const { orderId } = useParams();
  const id = Number(orderId);
  const { pushToast } = useToast();

  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [drafts, setDrafts] = useState<Record<number, LineDraft>>({});
  const [receivedOn, setReceivedOn] = useState("");
  const [idemKey, setIdemKey] = useState(createIdempotencyKey());
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!Number.isFinite(id)) return;
    setLoading(true);
    setError("");
    try {
      const detail = await api.getOrder(id);
      setOrder(detail);
      const next: Record<number, LineDraft> = {};
      for (const line of detail.lines) {
        const isZero =
          (line.unit_price !== null && /^0(?:\.0+)?$/.test(line.unit_price)) ||
          (line.line_total !== null && /^0(?:\.0+)?$/.test(line.line_total));
        next[line.id] = {
          checked: false,
          quantity: line.outstanding > 0 ? String(line.outstanding) : "",
          unitPrice: "",
          confirmZeroPrice: isZero,
        };
      }
      setDrafts(next);
      setIdemKey(createIdempotencyKey());
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const setLineDraft = (lineId: number, patch: Partial<LineDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [lineId]: { ...prev[lineId], ...patch },
    }));
    setIdemKey(createIdempotencyKey());
  };

  const selectAllOutstanding = () => {
    if (!order) return;
    setDrafts((prev) => {
      const next = { ...prev };
      for (const line of order.lines) {
        if (line.outstanding > 0) {
          next[line.id] = {
            ...next[line.id],
            checked: true,
            quantity: next[line.id]?.quantity || String(line.outstanding),
          };
        }
      }
      return next;
    });
    setIdemKey(createIdempotencyKey());
  };

  const submitBatchReceive = async () => {
    if (!order) return;
    setError("");
    const items: ReceiptItem[] = [];
    for (const line of order.lines) {
      const d = drafts[line.id];
      if (!d?.checked) continue;
      const qty = Number(d.quantity);
      if (!Number.isInteger(qty) || qty <= 0) {
        setError(`行 ${line.sku} 的实收数量须为正整数。`);
        return;
      }
      if (line.needs_price && !d.unitPrice.trim()) {
        setError(`行 ${line.sku} 缺少单价，请填写成交单价。`);
        return;
      }
      const zero =
        (line.needs_price && /^0(?:\.0+)?$/.test(d.unitPrice.trim())) ||
        (line.unit_price !== null && /^0(?:\.0+)?$/.test(line.unit_price)) ||
        (line.line_total !== null && /^0(?:\.0+)?$/.test(line.line_total));
      if (zero && !d.confirmZeroPrice) {
        setError(`行 ${line.sku} 为零元物料，请勾选确认零元收货。`);
        return;
      }
      items.push({
        line_id: line.id,
        quantity: qty,
        unit_price: line.needs_price ? d.unitPrice.trim() : null,
        confirm_zero_price: d.confirmZeroPrice,
      });
    }

    if (items.length === 0) {
      setError("请至少勾选一条待收订单行。");
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.receiveOrder(
        order.id,
        { items, received_on: receivedOn || null },
        idemKey,
      );
      pushToast(`已确认 ${res.receipts.length} 条订单行收货并入账`, "success");
      await load();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !order) {
    return <div className="empty-state">正在加载订单详情…</div>;
  }

  if (!order) {
    return (
      <div>
        <div className="banner banner-danger">{error || "未找到该订单。"}</div>
        <Link to="/receiving?tab=orders" className="btn" style={{ marginTop: "12px" }}>
          <ArrowLeft size={14} />
          返回订单列表
        </Link>
      </div>
    );
  }

  const outstandingCount = order.lines.filter((l) => l.outstanding > 0).length;
  const lineById = new Map(order.lines.map((l) => [l.id, l]));

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <div className="breadcrumbs">
            <Link to="/receiving?tab=orders">收货与盘点 / 订单列表</Link>
            <span>/</span>
            <span className="mono">{order.number}</span>
          </div>
          <h1 className="page-title">
            <span className="mono">{order.number}</span>
            <Badge tone={outstandingCount === 0 ? "success" : "warning"}>
              {outstandingCount === 0 ? "已全部收齐" : `${outstandingCount} 行待收货`}
            </Badge>
          </h1>
          <p className="page-subtitle">
            供应商：{order.supplier} · 导入时间：{formatDateTime(order.created_at)}
          </p>
        </div>

        <div className="page-actions">
          <Link to="/receiving?tab=scan" className="btn">
            转去扫码收货
          </Link>
        </div>
      </div>

      {error && <div className="banner banner-danger">{error}</div>}

      <section className="sheet">
        <div className="toolbar">
          <div className="toolbar-group">
            <h2 className="sheet-title">订单行核对与批量收货</h2>
            {outstandingCount > 0 && (
              <button type="button" className="btn btn-sm" onClick={selectAllOutstanding}>
                <CheckSquare size={14} />
                全选待收行
              </button>
            )}
          </div>
          <div className="toolbar-group">
            <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12.5px" }}>
              <span>收货日期：</span>
              <input
                type="date"
                className="input input-sm"
                style={{ width: "auto" }}
                value={receivedOn}
                onChange={(e) => {
                  setReceivedOn(e.target.value);
                  setIdemKey(createIdempotencyKey());
                }}
              />
            </label>
            <button
              type="button"
              id="btn-confirm-order-receipts"
              className="btn btn-primary btn-sm"
              disabled={submitting || outstandingCount === 0}
              onClick={() => void submitBatchReceive()}
            >
              {submitting ? "记账中…" : "确认所选行收货"}
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th style={{ width: "36px" }}>选</th>
                <th>行号</th>
                <th>C 编号</th>
                <th>名称 / 型号 / 封装</th>
                <th className="num">订购</th>
                <th className="num">已收</th>
                <th className="num">待收</th>
                <th className="num">单价 / 行实付</th>
                <th className="num">已入账金额</th>
                <th>本次实收</th>
                <th>补价 / 零元确认</th>
              </tr>
            </thead>
            <tbody>
              {order.lines.map((line) => {
                const d = drafts[line.id];
                const done = line.outstanding === 0;
                const isZero =
                  (line.needs_price && d && /^0(?:\.0+)?$/.test(d.unitPrice.trim())) ||
                  (line.unit_price !== null && /^0(?:\.0+)?$/.test(line.unit_price)) ||
                  (line.line_total !== null && /^0(?:\.0+)?$/.test(line.line_total));
                return (
                  <tr key={line.id} className={line.needs_price && !done ? "row-warn" : ""}>
                    <td>
                      <input
                        type="checkbox"
                        disabled={done}
                        checked={Boolean(d?.checked)}
                        onChange={(e) => setLineDraft(line.id, { checked: e.target.checked })}
                      />
                    </td>
                    <td className="mono">{line.source_line || "—"}</td>
                    <td className="mono" style={{ fontWeight: 700 }}>
                      {line.sku}
                    </td>
                    <td>
                      <div>{line.name || "—"}</div>
                      <div className="mono" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                        {[line.model, line.package].filter(Boolean).join(" · ")}
                      </div>
                    </td>
                    <td className="num">{line.ordered}</td>
                    <td className="num">{line.received}</td>
                    <td className="num">
                      {done ? <Badge tone="success">0</Badge> : <Badge tone="warning">{line.outstanding}</Badge>}
                    </td>
                    <td className="num">
                      {line.needs_price ? (
                        <Badge tone="warning">待补价</Badge>
                      ) : line.line_total !== null ? (
                        `实付 ${formatMoney(line.line_total)}`
                      ) : (
                        `单价 ${formatMoney(line.unit_price)}`
                      )}
                    </td>
                    <td className="num">{formatMoney(line.received_amount)}</td>
                    <td style={{ width: "110px" }}>
                      {!done && d && (
                        <input
                          type="number"
                          min={1}
                          max={line.outstanding}
                          step={1}
                          className="input input-sm mono"
                          value={d.quantity}
                          onChange={(e) =>
                            setLineDraft(line.id, { quantity: e.target.value, checked: true })
                          }
                        />
                      )}
                    </td>
                    <td style={{ minWidth: "150px" }}>
                      {!done && d && line.needs_price && (
                        <input
                          className="input input-sm mono"
                          placeholder="补录单价 (元)"
                          value={d.unitPrice}
                          onChange={(e) =>
                            setLineDraft(line.id, { unitPrice: e.target.value, checked: true })
                          }
                        />
                      )}
                      {!done && d && isZero && (
                        <label className="check-label" style={{ fontSize: "12px", marginTop: "4px" }}>
                          <input
                            type="checkbox"
                            checked={d.confirmZeroPrice}
                            onChange={(e) =>
                              setLineDraft(line.id, { confirmZeroPrice: e.target.checked })
                            }
                          />
                          <span>确认零元</span>
                        </label>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">历史收货流水 ({order.receipts.length})</h2>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>收货编号</th>
                <th>C 编号</th>
                <th>行标识</th>
                <th>收货日期</th>
                <th className="num">实收数量</th>
                <th className="num">入账金额</th>
                <th>关联流水 ID</th>
              </tr>
            </thead>
            <tbody>
              {order.receipts.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-state">
                    尚无确认收货记录。
                  </td>
                </tr>
              ) : (
                order.receipts.map((rec) => {
                  const line = lineById.get(rec.line_id);
                  return (
                    <tr key={rec.id}>
                      <td className="mono">#{rec.id}</td>
                      <td className="mono">{line?.sku ?? "—"}</td>
                      <td className="mono">{line?.source_line || "—"}</td>
                      <td className="mono">{rec.received_on}</td>
                      <td className="num">+{rec.quantity}</td>
                      <td className="num">{formatMoney(rec.amount)}</td>
                      <td className="mono">#{rec.movement_id}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
