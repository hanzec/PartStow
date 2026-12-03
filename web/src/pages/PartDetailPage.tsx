import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  Edit3,
  History,
  PackagePlus,
  Receipt,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { api, createIdempotencyKey, formatError } from "../api/client";
import type { BatchView, MovementView, PartView, ProjectView, VersionView } from "../api/types";
import { formatDateTime, formatMoney, MOVEMENT_KIND_META } from "../utils/format";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { PartFormModal } from "../components/parts/PartFormModal";
import { ReceivePartModal } from "../components/parts/ReceivePartModal";
import { StockCountModal } from "../components/parts/StockCountModal";
import { useToast } from "../components/ToastContext";

export function PartDetailPage() {
  const { partId } = useParams();
  const id = Number(partId);
  const navigate = useNavigate();
  const { pushToast } = useToast();

  const [part, setPart] = useState<PartView | null>(null);
  const [movements, setMovements] = useState<MovementView[]>([]);
  const [projectsById, setProjectsById] = useState<Map<number, ProjectView>>(new Map());
  const [versionsById, setVersionsById] = useState<Map<number, VersionView>>(new Map());
  const [batchesById, setBatchesById] = useState<Map<number, BatchView>>(new Map());

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeTab, setActiveTab] = useState<"purchases" | "ledger">("purchases");
  const [kindFilter, setKindFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const [editOpen, setEditOpen] = useState(false);
  const [receiveKind, setReceiveKind] = useState<"receipt" | "opening" | null>(null);
  const [countOpen, setCountOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");

  // Price correction modal
  const [correctTarget, setCorrectTarget] = useState<MovementView | null>(null);
  const [correctMode, setCorrectMode] = useState<"unit_price" | "amount">("unit_price");
  const [correctValue, setCorrectValue] = useState("");
  const [correctReason, setCorrectReason] = useState("");
  const [correctKey, setCorrectKey] = useState("");
  const [correctBusy, setCorrectBusy] = useState(false);
  const [correctErr, setCorrectErr] = useState("");

  const load = useCallback(async () => {
    if (!Number.isFinite(id)) return;
    setLoading(true);
    setError("");
    try {
      const [partData, movData, projectsData, batchesData] = await Promise.all([
        api.getPart(id),
        api.partMovements(id),
        api.listProjects(),
        api.listBatches(),
      ]);
      setPart(partData);
      setMovements(movData);
      const pMap = new Map(projectsData.map((p) => [p.id, p]));
      setProjectsById(pMap);
      setBatchesById(new Map(batchesData.map((b) => [b.id, b])));

      // Fetch versions for referenced projects so ledger displays readable rev codes
      const refProjectIds = Array.from(
        new Set(movData.map((m) => m.project_id).filter((pid): pid is number => pid !== null)),
      );
      if (refProjectIds.length > 0) {
        const versionLists = await Promise.all(refProjectIds.map((pid) => api.listVersions(pid)));
        const vMap = new Map<number, VersionView>();
        for (const list of versionLists) {
          for (const v of list) vMap.set(v.id, v);
        }
        setVersionsById(vMap);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const purchaseRows = useMemo(
    () => movements.filter((m) => m.kind === "receipt" || m.kind === "opening"),
    [movements],
  );

  const filteredLedger = useMemo(() => {
    return movements.filter((m) => {
      if (kindFilter && m.kind !== kindFilter) return false;
      if (dateFrom && m.occurred_on < dateFrom) return false;
      if (dateTo && m.occurred_on > dateTo) return false;
      return true;
    });
  }, [movements, kindFilter, dateFrom, dateTo]);

  // Determine whether a manual receipt/opening can still have its price corrected
  const hasLaterOutflow = (movementId: number) =>
    movements.some((m) => m.id > movementId && (m.kind === "issue" || m.kind === "count_loss"));

  const openPriceCorrection = (row: MovementView) => {
    setCorrectTarget(row);
    setCorrectMode("unit_price");
    setCorrectValue(row.effective_receipt_price || row.unit_price || "");
    setCorrectReason("");
    setCorrectKey(createIdempotencyKey());
    setCorrectErr("");
  };

  const submitPriceCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!part || !correctTarget) return;
    setCorrectErr("");
    if (!correctValue.trim() || !correctReason.trim()) {
      setCorrectErr("请填写更正金额/单价及更正原因。");
      return;
    }
    const mode = correctTarget.kind === "opening" ? "unit_price" : correctMode;
    setCorrectBusy(true);
    try {
      await api.correctPartPrice(
        part.id,
        correctTarget.id,
        {
          unit_price: mode === "unit_price" ? correctValue.trim() : null,
          amount: mode === "amount" ? correctValue.trim() : null,
          reason: correctReason.trim(),
        },
        correctKey,
      );
      pushToast("已生成价格更正差额流水并重算库存均价", "success");
      setCorrectTarget(null);
      await load();
    } catch (err) {
      setCorrectErr(formatError(err));
    } finally {
      setCorrectBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!part) return;
    setDeleteBusy(true);
    setDeleteErr("");
    try {
      await api.deletePart(part.id);
      pushToast(`已删除未使用元件 ${part.sku}`, "success");
      navigate("/inventory");
    } catch (err) {
      setDeleteErr(formatError(err));
    } finally {
      setDeleteBusy(false);
    }
  };

  if (loading && !part) {
    return <div className="empty-state">正在加载元件档案…</div>;
  }

  if (error || !part) {
    return (
      <div>
        <div className="banner banner-danger">{error || "未找到该元件。"}</div>
        <Link to="/inventory" className="btn" style={{ marginTop: "12px" }}>
          <ArrowLeft size={14} />
          返回库存总览
        </Link>
      </div>
    );
  }

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <div className="breadcrumbs">
            <Link to="/inventory">库存总览</Link>
            <span>/</span>
            <span className="mono">{part.sku}</span>
          </div>
          <h1 className="page-title">
            <span className="sku-chip" style={{ fontSize: "16px", padding: "3px 9px" }}>
              {part.sku}
            </span>
            <span>{part.name || "未命名元件"}</span>
          </h1>
          <p className="page-subtitle">
            型号：<span className="mono">{part.model || "—"}</span> · 封装：
            <span className="mono">{part.package || "—"}</span> · 库位：{part.location || "—"}
          </p>
        </div>

        <div className="page-actions">
          <button type="button" className="btn" onClick={() => setEditOpen(true)}>
            <Edit3 size={14} />
            编辑信息
          </button>
          <button type="button" className="btn" onClick={() => setCountOpen(true)}>
            <SlidersHorizontal size={14} />
            库存盘点
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setReceiveKind("receipt")}
          >
            <PackagePlus size={14} />
            手工入库 / 期初
          </button>
          {movements.length === 0 && part.reserved === 0 && (
            <button type="button" className="btn btn-danger" onClick={() => setDeleteOpen(true)}>
              <Trash2 size={14} />
              删除
            </button>
          )}
        </div>
      </div>

      {/* Cost & Stock KPIs */}
      <section className="ledger-strip">
        <div className="ledger-cell">
          <div className="ledger-label">当前实存</div>
          <div className="ledger-value">{part.quantity}</div>
          <div className="ledger-sub">颗</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">批次已预留</div>
          <div className="ledger-value warn">{part.reserved}</div>
          <div className="ledger-sub">颗</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">全局可用量</div>
          <div className="ledger-value accent">{part.available}</div>
          <div className="ledger-sub">颗</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">最新采购单价</div>
          <div className="ledger-value">{formatMoney(part.latest_price)}</div>
          <div className="ledger-sub">最近一次入库</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">移动加权均价</div>
          <div className="ledger-value accent">{formatMoney(part.average_cost)}</div>
          <div className="ledger-sub">账面金额 ÷ 实存</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">库存账面金额</div>
          <div className="ledger-value">{formatMoney(part.amount)}</div>
          <div className="ledger-sub">CNY</div>
        </div>
      </section>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${activeTab === "purchases" ? "active" : ""}`}
          onClick={() => setActiveTab("purchases")}
        >
          <Receipt size={15} />
          购买与入库记录 ({purchaseRows.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "ledger" ? "active" : ""}`}
          onClick={() => setActiveTab("ledger")}
        >
          <History size={15} />
          库存增减流水 ({movements.length})
        </button>
      </div>

      {activeTab === "purchases" && (
        <section className="sheet">
          <div className="sheet-header">
            <h2 className="sheet-title">购买记录与入库单价</h2>
            <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
              仅手工收货或期初记录在未发生后续出库前支持「更正价格」
            </span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>类型</th>
                  <th>供应商</th>
                  <th>订单 / 手工单据</th>
                  <th className="num">实收数量</th>
                  <th className="num">成交单价</th>
                  <th className="num">本笔实付金额</th>
                  <th className="num">更正后有效额</th>
                  <th style={{ textAlign: "right" }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {purchaseRows.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="empty-state">
                      尚无采购入库或期初登记记录。
                    </td>
                  </tr>
                ) : (
                  purchaseRows.map((row) => {
                    const meta = MOVEMENT_KIND_META[row.kind] ?? { label: row.kind, tone: "neutral" as const };
                    const corrected =
                      row.effective_receipt_amount && row.effective_receipt_amount !== row.amount;
                    const lockedByOutflow = hasLaterOutflow(row.id);
                    return (
                      <tr key={row.id}>
                        <td className="mono">{row.occurred_on}</td>
                        <td>
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td>{row.supplier || "—"}</td>
                        <td className="mono">{row.source || "—"}</td>
                        <td className="num">+{row.quantity}</td>
                        <td className="num">{formatMoney(row.unit_price)}</td>
                        <td className="num">{formatMoney(row.amount)}</td>
                        <td className="num">
                          {corrected ? (
                            <span style={{ color: "var(--status-info)", fontWeight: 600 }}>
                              {formatMoney(row.effective_receipt_amount)} (单价 {formatMoney(row.effective_receipt_price)})
                            </span>
                          ) : (
                            formatMoney(row.effective_receipt_amount)
                          )}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={lockedByOutflow}
                            title={
                              lockedByOutflow
                                ? "该笔入库之后已发生领料或盘亏，不可调整价格"
                                : "对录错价格的手工收货/期初提交差额更正"
                            }
                            onClick={() => openPriceCorrection(row)}
                          >
                            更正价格
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {activeTab === "ledger" && (
        <section className="sheet">
          <div className="toolbar">
            <div className="toolbar-group">
              <select
                className="select input-sm"
                style={{ width: "auto" }}
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value)}
              >
                <option value="">全部流水类型</option>
                <option value="receipt">采购收货</option>
                <option value="opening">期初建档</option>
                <option value="issue">项目领料</option>
                <option value="return">项目退料</option>
                <option value="count_gain">盘盈</option>
                <option value="count_loss">盘亏</option>
                <option value="count_check">盘点核对</option>
                <option value="price_correction">价格更正</option>
              </select>
              <input
                type="date"
                className="input input-sm"
                style={{ width: "auto" }}
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                aria-label="开始日期"
              />
              <span style={{ color: "var(--ink-muted)" }}>至</span>
              <input
                type="date"
                className="input input-sm"
                style={{ width: "auto" }}
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                aria-label="结束日期"
              />
            </div>
            {(kindFilter || dateFrom || dateTo) && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setKindFilter("");
                  setDateFrom("");
                  setDateTo("");
                }}
              >
                清空筛选
              </button>
            )}
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>业务日期</th>
                  <th>类型</th>
                  <th>项目 / 版本 / 批次 / 原因</th>
                  <th className="num">数量变动</th>
                  <th className="num">计价单价</th>
                  <th className="num">变动金额</th>
                  <th className="num">结存数量</th>
                  <th className="num">结存金额</th>
                  <th>操作者</th>
                </tr>
              </thead>
              <tbody>
                {filteredLedger.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="empty-state">
                      暂无符合条件的流水记录。
                    </td>
                  </tr>
                ) : (
                  filteredLedger.map((row) => {
                    const meta = MOVEMENT_KIND_META[row.kind] ?? { label: row.kind, tone: "neutral" as const };
                    const project = row.project_id ? projectsById.get(row.project_id) : undefined;
                    const version = row.version_id ? versionsById.get(row.version_id) : undefined;
                    const batch = row.batch_id ? batchesById.get(row.batch_id) : undefined;
                    return (
                      <tr key={row.id}>
                        <td className="mono" style={{ color: "var(--ink-muted)" }}>
                          {row.id}
                        </td>
                        <td className="mono">
                          <div>{row.occurred_on}</div>
                          <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                            {formatDateTime(row.created_at)}
                          </div>
                        </td>
                        <td>
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td>
                          {row.project_id && row.batch_id ? (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" }}>
                              <Link to={`/projects/${row.project_id}`}>
                                {project ? project.name : `项目 #${row.project_id}`}
                              </Link>
                              <span>/</span>
                              <span className="mono">{version ? version.code : `版本 #${row.version_id}`}</span>
                              <span>/</span>
                              <Link to={`/batches/${row.batch_id}`}>
                                {batch ? batch.name : `批次 #${row.batch_id}`}
                              </Link>
                              {row.kind === "issue" && row.returnable_quantity > 0 && (
                                <Badge tone="info">可退 {row.returnable_quantity}</Badge>
                              )}
                            </div>
                          ) : (
                            <span>
                              {row.supplier ? `${row.supplier} · ` : ""}
                              {row.source || (row.original_id ? `冲正原流水 #${row.original_id}` : "—")}
                            </span>
                          )}
                        </td>
                        <td
                          className="num"
                          style={{
                            fontWeight: 600,
                            color:
                              row.quantity > 0
                                ? "var(--status-success)"
                                : row.quantity < 0
                                  ? "var(--status-danger)"
                                  : "var(--ink-muted)",
                          }}
                        >
                          {row.quantity > 0 ? `+${row.quantity}` : row.quantity}
                        </td>
                        <td className="num">{formatMoney(row.unit_price)}</td>
                        <td className="num">{formatMoney(row.amount)}</td>
                        <td className="num">{row.balance_quantity}</td>
                        <td className="num" style={{ fontWeight: 600 }}>
                          {formatMoney(row.balance_amount)}
                        </td>
                        <td className="mono" style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
                          {row.actor}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Modals */}
      <PartFormModal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        part={part}
        onSaved={(updated) => setPart(updated)}
      />

      <ReceivePartModal
        open={Boolean(receiveKind)}
        onClose={() => setReceiveKind(null)}
        part={part}
        defaultKind={receiveKind ?? "receipt"}
        onReceived={() => void load()}
      />

      <StockCountModal
        open={countOpen}
        onClose={() => setCountOpen(false)}
        part={part}
        onCounted={() => void load()}
      />

      <Modal
        open={Boolean(correctTarget)}
        onClose={() => setCorrectTarget(null)}
        title={correctTarget ? `价格更正 · 流水 #${correctTarget.id}` : "价格更正"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCorrectTarget(null)} disabled={correctBusy}>
              取消
            </button>
            <button type="submit" form="correct-price-form" className="btn btn-primary" disabled={correctBusy}>
              {correctBusy ? "提交中…" : "确认更正"}
            </button>
          </>
        }
      >
        {correctTarget && (
          <form
            id="correct-price-form"
            onSubmit={submitPriceCorrection}
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            <div className="banner">
              原数量 <strong className="mono">{correctTarget.quantity}</strong> 颗 · 当前有效金额{" "}
              <strong className="mono">{formatMoney(correctTarget.effective_receipt_amount || correctTarget.amount)}</strong>
            </div>
            {correctErr && <div className="banner banner-danger">{correctErr}</div>}

            <div className="form-grid">
              <label className="field">
                <span className="field-label">更正方式</span>
                <select
                  className="select"
                  value={correctTarget.kind === "opening" ? "unit_price" : correctMode}
                  disabled={correctTarget.kind === "opening"}
                  onChange={(e) => {
                    setCorrectMode(e.target.value as "unit_price" | "amount");
                    setCorrectKey(createIdempotencyKey());
                  }}
                >
                  <option value="unit_price">更正为新单价 (元)</option>
                  <option value="amount">更正为新实付总额 (元)</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">目标金额 / 单价 (元) *</span>
                <input
                  id="correct-price-value"
                  className="input mono"
                  value={correctValue}
                  onChange={(e) => {
                    setCorrectValue(e.target.value);
                    setCorrectKey(createIdempotencyKey());
                  }}
                  required
                />
              </label>
            </div>

            <label className="field">
              <span className="field-label">更正原因 *</span>
              <input
                id="correct-price-reason"
                className="input"
                value={correctReason}
                onChange={(e) => {
                  setCorrectReason(e.target.value);
                  setCorrectKey(createIdempotencyKey());
                }}
                placeholder="例如 核对发票调整实际单价"
                required
              />
            </label>
          </form>
        )}
      </Modal>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={`删除元件 · ${part.sku}`}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setDeleteOpen(false)} disabled={deleteBusy}>
              取消
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void handleDelete()} disabled={deleteBusy}>
              {deleteBusy ? "删除中…" : "确认删除"}
            </button>
          </>
        }
      >
        {deleteErr && <div className="banner banner-danger">{deleteErr}</div>}
        <p style={{ margin: 0 }}>
          确认删除未产生任何流水的元件 <strong className="mono">{part.sku}</strong>？此操作不可撤销。
        </p>
      </Modal>
    </div>
  );
}
