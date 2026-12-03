import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ArrowLeft,
  CheckSquare,
  Download,
  Eye,
  Lock,
  PackageCheck,
  RefreshCw,
  RotateCcw,
  Settings2,
  XCircle,
} from "lucide-react";
import { ApiError, api, createIdempotencyKey, formatError } from "../api/client";
import type {
  BatchView,
  MovementView,
  PartView,
  PlanLine,
  PlanView,
  ProjectView,
  SnapshotDifference,
  SnapshotSummary,
  SnapshotView,
  UsageReport,
  VersionView,
} from "../api/types";
import { BATCH_STATUS_META, formatMoney } from "../utils/format";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { PartFormModal } from "../components/parts/PartFormModal";
import { useToast } from "../components/ToastContext";

export function BatchDetailPage() {
  const { batchId } = useParams();
  const id = Number(batchId);
  const { pushToast } = useToast();

  const [batch, setBatch] = useState<BatchView | null>(null);
  const [project, setProject] = useState<ProjectView | null>(null);
  const [version, setVersion] = useState<VersionView | null>(null);
  const [snapshot, setSnapshot] = useState<SnapshotView | null>(null);
  const [versionSnapshots, setVersionSnapshots] = useState<SnapshotSummary[]>([]);
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [partsBySku, setPartsBySku] = useState<Map<string, PartView>>(new Map());

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Multi-issue picklist mode
  const [multiMode, setMultiMode] = useState(false);
  const [pickChecked, setPickChecked] = useState<Record<number, boolean>>({});
  const [pickQty, setPickQty] = useState<Record<number, string>>({});
  const [pickKey, setPickKey] = useState(createIdempotencyKey());
  const [pickBusy, setPickBusy] = useState(false);

  // Reserve / Release single row modal
  const [resModal, setResModal] = useState<{ row: PlanLine; action: "reserve" | "release" } | null>(null);
  const [resQty, setResQty] = useState("");
  const [resBusy, setResBusy] = useState(false);
  const [resErr, setResErr] = useState("");

  // Single issue modal
  const [issueModal, setIssueModal] = useState<PlanLine | null>(null);
  const [issueQty, setIssueQty] = useState("");
  const [issueKey, setIssueKey] = useState(createIdempotencyKey());
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueErr, setIssueErr] = useState("");

  // Return modal
  const [returnTarget, setReturnTarget] = useState<{ sku: string; partId: number } | null>(null);
  const [returnMovements, setReturnMovements] = useState<MovementView[]>([]);
  const [returnMovId, setReturnMovId] = useState<number>(0);
  const [returnQty, setReturnQty] = useState("1");
  const [returnKey, setReturnKey] = useState(createIdempotencyKey());
  const [returnBusy, setReturnBusy] = useState(false);
  const [returnErr, setReturnErr] = useState("");

  // Purchase preview modal
  const [purchasePreviewOpen, setPurchasePreviewOpen] = useState(false);

  // Edit batch plan (sets / snapshot / name) modal
  const [planEditOpen, setPlanEditOpen] = useState(false);
  const [editName, setEditName] = useState("");
  const [editSets, setEditSets] = useState("");
  const [editSnapId, setEditSnapId] = useState<number>(0);
  const [editDiff, setEditDiff] = useState<SnapshotDifference | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState("");

  // End / Cancel confirmation
  const [endAction, setEndAction] = useState<"closed" | "cancelled" | null>(null);
  const [endBusy, setEndBusy] = useState(false);

  // Create missing part modal
  const [newSkuPrefill, setNewSkuPrefill] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    if (!Number.isFinite(id)) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const b = await api.getBatch(id);
      if (seq !== loadSeqRef.current) return;
      setBatch(b);

      const [allProjects, snap, allParts] = await Promise.all([
        api.listProjects(),
        api.getSnapshot(b.snapshot_id),
        api.listParts(),
      ]);
      if (seq !== loadSeqRef.current) return;
      setSnapshot(snap);
      setPartsBySku(new Map(allParts.map((p) => [p.sku, p])));

      const verLists = await Promise.all(allProjects.map((p) => api.listVersions(p.id)));
      if (seq !== loadSeqRef.current) return;
      let foundProj: ProjectView | null = null;
      let foundVer: VersionView | null = null;
      for (let idx = 0; idx < allProjects.length; idx++) {
        const p = allProjects[idx];
        const hit = (verLists[idx] ?? []).find((v) => v.id === b.version_id);
        if (hit) {
          foundProj = p;
          foundVer = hit;
          break;
        }
      }
      setProject(foundProj);
      setVersion(foundVer);

      if (foundProj) {
        const [useRep, snapList] = await Promise.all([
          api.projectUsage(foundProj.id, { batch_id: b.id }),
          api.listSnapshots(foundProj.id, b.version_id),
        ]);
        if (seq !== loadSeqRef.current) return;
        setUsage(useRep);
        setVersionSnapshots(snapList);
      }

      if (b.status === "open") {
        try {
          const p = await api.previewMaterialPlan({ batch_id: b.id });
          if (seq !== loadSeqRef.current) return;
          setPlan(p);
        } catch (planErr) {
          if (seq !== loadSeqRef.current) return;
          if (planErr instanceof ApiError && planErr.status === 409) {
            const latest = await api.getBatch(id);
            if (seq !== loadSeqRef.current) return;
            setBatch(latest);
            setPlan(null);
          } else {
            throw planErr;
          }
        }
      } else {
        setPlan(null);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(formatError(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasIssuedAny = useMemo(
    () => Boolean(usage?.rows.some((r) => r.issued > 0)),
    [usage],
  );

  // One-click reserve max available for all parts
  const handleMaxReserveAll = async () => {
    if (!batch || !plan) return;
    const targets: Record<number, number> = {};
    for (const row of plan.rows) {
      if (!row.part_id) continue;
      const maxTarget = Math.min(row.remaining, row.reserved + row.available);
      if (maxTarget > 0) {
        targets[row.part_id] = maxTarget;
      }
    }
    try {
      await api.changeBatch(batch.id, { reservations: targets });
      pushToast("已按当前全局可用库存最大化更新本批预留", "success");
      await load();
    } catch (err) {
      pushToast(formatError(err), "error");
      await load();
    }
  };

  const handleReserveOrRelease = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batch || !resModal || !resModal.row.part_id) return;
    const qty = Number(resQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      setResErr("数量须为正整数。");
      return;
    }
    setResBusy(true);
    setResErr("");
    try {
      if (resModal.action === "reserve") {
        await api.reserveBatchPart(batch.id, { part_id: resModal.row.part_id, quantity: qty });
        pushToast(`已为 ${resModal.row.sku} 预留 +${qty} 颗`, "success");
      } else {
        await api.releaseBatchPart(batch.id, { part_id: resModal.row.part_id, quantity: qty });
        pushToast(`已释放 ${resModal.row.sku} 预留 ${qty} 颗`, "success");
      }
      setResModal(null);
      await load();
    } catch (err) {
      setResErr(formatError(err));
      await load();
    } finally {
      setResBusy(false);
    }
  };

  const handleSingleIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batch || !issueModal || !issueModal.part_id) return;
    const qty = Number(issueQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      setIssueErr("领料数量须为正整数。");
      return;
    }
    setIssueBusy(true);
    setIssueErr("");
    try {
      await api.issueBatchPart(batch.id, { part_id: issueModal.part_id, quantity: qty }, issueKey);
      pushToast(`已领出 ${issueModal.sku} ${qty} 颗`, "success");
      setIssueModal(null);
      await load();
    } catch (err) {
      setIssueErr(formatError(err));
      await load();
    } finally {
      setIssueBusy(false);
    }
  };

  const initMultiPick = () => {
    if (!plan) return;
    const checked: Record<number, boolean> = {};
    const qty: Record<number, string> = {};
    for (const r of plan.rows) {
      if (!r.part_id) continue;
      const drawable = r.reserved + r.available;
      const suggest = Math.min(r.remaining, drawable);
      if (suggest > 0) {
        checked[r.part_id] = true;
        qty[r.part_id] = String(suggest);
      }
    }
    setPickChecked(checked);
    setPickQty(qty);
    setPickKey(createIdempotencyKey());
    setMultiMode(true);
  };

  const submitMultiIssue = async () => {
    if (!batch || !plan) return;
    const items: { part_id: number; quantity: number }[] = [];
    for (const r of plan.rows) {
      if (!r.part_id || !pickChecked[r.part_id]) continue;
      const q = Number(pickQty[r.part_id]);
      if (!Number.isInteger(q) || q <= 0) {
        pushToast(`${r.sku} 领料数量须为正整数`, "error");
        return;
      }
      items.push({ part_id: r.part_id, quantity: q });
    }
    if (items.length === 0) {
      pushToast("请至少勾选一项物料进行整批领料", "error");
      return;
    }
    setPickBusy(true);
    try {
      const res = await api.issueManyBatchParts(batch.id, items, pickKey);
      pushToast(`已整批领料 ${res.items.length} 种元件并按加权均价扣减库存`, "success");
      setMultiMode(false);
      await load();
    } catch (err) {
      pushToast(formatError(err), "error");
      await load();
    } finally {
      setPickBusy(false);
    }
  };

  const openReturnModal = async (sku: string, partId: number) => {
    setReturnTarget({ sku, partId });
    setReturnErr("");
    setReturnQty("1");
    setReturnKey(createIdempotencyKey());
    try {
      const movs = await api.partMovements(partId, { batch_id: id, kind: "issue" });
      const returnable = movs.filter((m) => m.returnable_quantity > 0);
      setReturnMovements(returnable);
      setReturnMovId(returnable[0]?.id ?? 0);
    } catch (err) {
      setReturnErr(formatError(err));
    }
  };

  const handleReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batch || !returnMovId) {
      setReturnErr("没有可退回的领料流水。");
      return;
    }
    const qty = Number(returnQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      setReturnErr("退料数量须为正整数。");
      return;
    }
    setReturnBusy(true);
    setReturnErr("");
    try {
      await api.returnBatchPart(batch.id, { movement_id: returnMovId, quantity: qty }, returnKey);
      pushToast(`已按原领料单退回 ${returnTarget?.sku} ${qty} 颗`, "success");
      setReturnTarget(null);
      await load();
    } catch (err) {
      setReturnErr(formatError(err));
    } finally {
      setReturnBusy(false);
    }
  };

  const openPlanEdit = () => {
    if (!batch) return;
    setEditName(batch.name);
    setEditSets(String(batch.sets));
    setEditSnapId(batch.snapshot_id);
    setEditDiff(null);
    setEditErr("");
    setPlanEditOpen(true);
  };

  useEffect(() => {
    if (!planEditOpen || !batch || !editSnapId || editSnapId === batch.snapshot_id) {
      setEditDiff(null);
      return;
    }
    void api
      .compareSnapshots(batch.snapshot_id, editSnapId)
      .then(setEditDiff)
      .catch(() => setEditDiff(null));
  }, [planEditOpen, batch, editSnapId]);

  const handleSavePlanEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batch) return;
    const setsNum = Number(editSets);
    if (!Number.isInteger(setsNum) || setsNum <= 0) {
      setEditErr("套数须为正整数。");
      return;
    }
    setEditBusy(true);
    setEditErr("");
    try {
      const planChanged = setsNum !== batch.sets || editSnapId !== batch.snapshot_id;
      const payload: {
        name?: string;
        sets?: number;
        snapshot_id?: number;
        reservations?: Record<string, number>;
      } = {};
      if (editName.trim() && editName.trim() !== batch.name) {
        payload.name = editName.trim();
      }
      if (planChanged) {
        payload.sets = setsNum;
        payload.snapshot_id = editSnapId;
        // Clamp existing reservations to the revised demand so shrinkage stays valid atomically
        const targetSnap = versionSnapshots.find((s) => s.id === editSnapId) ?? snapshot;
        if (targetSnap && plan) {
          const perBoard = new Map(targetSnap.parts.map((p) => [p.sku, p.quantity]));
          const clamped: Record<string, number> = {};
          for (const row of plan.rows) {
            if (row.part_id && row.reserved > 0) {
              const newPlanned = (perBoard.get(row.sku) ?? 0) * setsNum;
              const maxKeep = Math.max(0, newPlanned - row.net_used);
              const keep = Math.min(row.reserved, maxKeep);
              if (keep > 0) clamped[String(row.part_id)] = keep;
            }
          }
          payload.reservations = clamped;
        }
      }
      await api.changeBatch(batch.id, payload);
      pushToast("已更新制作批次计划", "success");
      setPlanEditOpen(false);
      await load();
    } catch (err) {
      setEditErr(formatError(err));
    } finally {
      setEditBusy(false);
    }
  };

  const handleEndBatch = async () => {
    if (!batch || !endAction) return;
    setEndBusy(true);
    try {
      await api.changeBatch(batch.id, { status: endAction });
      pushToast(endAction === "closed" ? "批次已结批，剩余预留已释放" : "批次已取消，剩余预留已释放", "success");
      setEndAction(null);
      await load();
    } catch (err) {
      pushToast(formatError(err), "error");
    } finally {
      setEndBusy(false);
    }
  };

  const handleDownloadCsv = async () => {
    if (!batch) return;
    try {
      const { filename, saved, savedPath } = await api.downloadPurchaseCsv(batch.id);
      if (saved === false) {
        pushToast("已取消导出采购清单", "info");
        return;
      }
      const hasShortage = plan?.rows.some((r) => r.shortage > 0);
      if (savedPath) {
        pushToast(`已保存采购清单至 ${savedPath}`, "success");
        return;
      }
      pushToast(
        hasShortage
          ? `已导出采购缺口清单 ${filename}`
          : `库存已满足全部需求，本次无需采购（已下载空表头 ${filename}）`,
        "success",
      );
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  };

  if (loading && !batch) {
    return <div className="empty-state">正在加载制作批次工作台…</div>;
  }

  if (error || !batch) {
    return (
      <div>
        <div className="banner banner-danger">{error || "未找到该批次。"}</div>
        <Link to="/batches" className="btn" style={{ marginTop: "12px" }}>
          <ArrowLeft size={14} />
          返回批次列表
        </Link>
      </div>
    );
  }

  const statusMeta = BATCH_STATUS_META[batch.status] ?? { label: batch.status, tone: "neutral" as const };
  const shortageRows = plan?.rows.filter((r) => r.shortage > 0) ?? [];
  const totalShortageCount = shortageRows.reduce((acc, r) => acc + r.shortage, 0);

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <div className="breadcrumbs">
            <Link to="/batches">备料与领退料</Link>
            <span>/</span>
            {project && (
              <>
                <Link to={`/projects/${project.id}`}>{project.name}</Link>
                <span>/</span>
              </>
            )}
            <span className="mono">{version?.code ?? `v${batch.version_id}`}</span>
            <span>/</span>
            <span className="mono">#{batch.id}</span>
          </div>
          <h1 className="page-title">
            <span>{batch.name}</span>
            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
          </h1>
          <p className="page-subtitle">
            套数：<strong className="mono">{batch.sets}</strong> 套 · BOM 快照{" "}
            <span className="mono">#{batch.snapshot_id}</span>
            {snapshot && ` (${snapshot.scope} / ${snapshot.variant})`}
          </p>
        </div>

        <div className="page-actions">
          {batch.status === "open" && (
            <>
              <button type="button" className="btn" onClick={openPlanEdit}>
                <Settings2 size={14} />
                {hasIssuedAny ? "重命名批次" : "调整套数 / 切换快照"}
              </button>
              <button
                type="button"
                id="btn-close-batch"
                className="btn"
                onClick={() => setEndAction("closed")}
              >
                <Lock size={14} />
                结束批次
              </button>
              <button
                type="button"
                id="btn-cancel-batch"
                className="btn btn-danger"
                onClick={() => setEndAction("cancelled")}
              >
                <XCircle size={14} />
                取消批次
              </button>
            </>
          )}
        </div>
      </div>

      {/* KPI Strip */}
      <section className="ledger-strip">
        <div className="ledger-cell">
          <div className="ledger-label">制板套数</div>
          <div className="ledger-value">{batch.sets}</div>
          <div className="ledger-sub">套</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">BOM 物料种数</div>
          <div className="ledger-value">{plan ? plan.rows.length : usage?.rows.length ?? "—"}</div>
          <div className="ledger-sub">种 C 编号</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">待采购缺口种数</div>
          <div className={`ledger-value ${shortageRows.length > 0 ? "warn" : "accent"}`}>
            {batch.status === "open" ? shortageRows.length : 0}
          </div>
          <div className="ledger-sub">合计缺 {totalShortageCount} 颗</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">本批净用料成本</div>
          <div className="ledger-value accent">{usage ? formatMoney(usage.net_cost) : "—"}</div>
          <div className="ledger-sub">CNY（已固化出库价）</div>
        </div>
      </section>

      {batch.status !== "open" ? (
        <div className="banner banner-info" style={{ marginBottom: "16px" }}>
          <span>
            该制作批次当前状态为「{statusMeta.label}」，剩余预留已自动释放；缺口测算、采购导出与领退料入口已关闭，历史领退料与成本记录保留在下方。
          </span>
        </div>
      ) : (
        plan && (
          <section className="sheet">
            <div className="toolbar">
              <div className="toolbar-group">
                <h2 className="sheet-title">
                  <PackageCheck size={16} />
                  备料预留、缺口与领退料
                </h2>
                <button type="button" className="btn btn-sm" onClick={() => void load()}>
                  <RefreshCw size={13} />
                  刷新余额
                </button>
              </div>
              <div className="toolbar-group">
                <button
                  type="button"
                  id="btn-max-reserve-all"
                  className="btn btn-sm"
                  onClick={() => void handleMaxReserveAll()}
                >
                  一键预留可用库存
                </button>
                <button
                  type="button"
                  id="btn-preview-purchase"
                  className="btn btn-sm"
                  onClick={() => setPurchasePreviewOpen(true)}
                >
                  <Eye size={13} />
                  预览采购清单 ({shortageRows.length})
                </button>
                <button
                  type="button"
                  id="btn-download-purchase-csv"
                  className="btn btn-sm"
                  onClick={() => void handleDownloadCsv()}
                >
                  <Download size={13} />
                  导出采购 CSV
                </button>
                {!multiMode ? (
                  <button
                    type="button"
                    id="btn-multi-issue-mode"
                    className="btn btn-sm btn-primary"
                    onClick={initMultiPick}
                  >
                    <CheckSquare size={13} />
                    整批领料
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setMultiMode(false)}
                      disabled={pickBusy}
                    >
                      取消整批领料
                    </button>
                    <button
                      type="button"
                      id="btn-confirm-multi-issue"
                      className="btn btn-sm btn-primary"
                      onClick={() => void submitMultiIssue()}
                      disabled={pickBusy}
                    >
                      {pickBusy ? "领料中…" : "确认整批领出"}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    {multiMode && <th style={{ width: "34px" }}>领</th>}
                    <th>C 编号</th>
                    <th>元件名称 / 型号 / 库位</th>
                    <th className="num">单板</th>
                    <th className="num">计划需求</th>
                    <th className="num">已净领</th>
                    <th className="num">本批待领</th>
                    <th className="num">本批预留</th>
                    <th className="num">全局可用</th>
                    <th className="num">在途待收</th>
                    <th className="num">需购缺口</th>
                    {multiMode ? (
                      <th style={{ width: "110px" }}>本次领料数</th>
                    ) : (
                      <th style={{ textAlign: "right" }}>操作</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {plan.rows.map((row) => {
                    const part = partsBySku.get(row.sku);
                    const drawable = row.reserved + row.available;
                    return (
                      <tr key={row.sku} className={row.shortage > 0 ? "row-warn" : ""}>
                        {multiMode && (
                          <td>
                            {row.part_id && (
                              <input
                                type="checkbox"
                                checked={Boolean(pickChecked[row.part_id])}
                                onChange={(e) =>
                                  setPickChecked((prev) => ({
                                    ...prev,
                                    [row.part_id!]: e.target.checked,
                                  }))
                                }
                              />
                            )}
                          </td>
                        )}
                        <td>
                          {row.part_id ? (
                            <Link to={`/parts/${row.part_id}`} className="sku-chip" style={{ textDecoration: "none" }}>
                              {row.sku}
                            </Link>
                          ) : (
                            <span className="sku-chip">{row.sku}</span>
                          )}
                        </td>
                        <td>
                          {part ? (
                            <>
                              <div style={{ fontWeight: 600 }}>{part.name || "—"}</div>
                              <div className="mono" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                                {[part.model, part.package, part.location ? `库位 ${part.location}` : ""]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            </>
                          ) : (
                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                              <Badge tone="warning">库存无此料号</Badge>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => setNewSkuPrefill(row.sku)}
                              >
                                去建档
                              </button>
                            </div>
                          )}
                        </td>
                        <td className="num">{row.per_board}</td>
                        <td className="num">{row.planned}</td>
                        <td className="num">{row.net_used}</td>
                        <td className="num" style={{ fontWeight: 600 }}>
                          {row.remaining}
                        </td>
                        <td className="num" style={{ color: "var(--status-info)", fontWeight: 600 }}>
                          {row.reserved}
                        </td>
                        <td className="num">{row.available}</td>
                        <td className="num">{row.outstanding}</td>
                        <td className="num">
                          {row.shortage > 0 ? (
                            <Badge tone="warning">{row.shortage}</Badge>
                          ) : (
                            <Badge tone="success">0</Badge>
                          )}
                        </td>
                        {multiMode ? (
                          <td>
                            {row.part_id && (
                              <input
                                type="number"
                                min={1}
                                max={drawable}
                                step={1}
                                className="input input-sm mono"
                                value={pickQty[row.part_id] ?? ""}
                                onChange={(e) => {
                                  setPickQty((prev) => ({ ...prev, [row.part_id!]: e.target.value }));
                                  setPickChecked((prev) => ({ ...prev, [row.part_id!]: true }));
                                  setPickKey(createIdempotencyKey());
                                }}
                              />
                            )}
                          </td>
                        ) : (
                          <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                            {row.part_id ? (
                              <div style={{ display: "inline-flex", gap: "5px" }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={row.remaining <= row.reserved || row.available === 0}
                                  onClick={() => {
                                    setResModal({ row, action: "reserve" });
                                    setResQty(
                                      String(Math.min(row.remaining - row.reserved, row.available)),
                                    );
                                    setResErr("");
                                  }}
                                >
                                  预留
                                </button>
                                {row.reserved > 0 && (
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    onClick={() => {
                                      setResModal({ row, action: "release" });
                                      setResQty(String(row.reserved));
                                      setResErr("");
                                    }}
                                  >
                                    释放
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={drawable === 0}
                                  onClick={() => {
                                    setIssueModal(row);
                                    setIssueQty(String(Math.min(row.remaining || drawable, drawable)));
                                    setIssueKey(createIdempotencyKey());
                                    setIssueErr("");
                                  }}
                                >
                                  领料
                                </button>
                                {row.net_used > 0 && (
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    onClick={() => void openReturnModal(row.sku, row.part_id!)}
                                  >
                                    <RotateCcw size={12} />
                                    退料
                                  </button>
                                )}
                              </div>
                            ) : (
                              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>需先采购或建档</span>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )
      )}

      {/* Historical / Current Batch Usage Ledger */}
      <section className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">本批次领退料成本汇总</h2>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>C 编号</th>
                <th>元件名称</th>
                <th className="num">计划</th>
                <th className="num">已领</th>
                <th className="num">已退</th>
                <th className="num">净用量</th>
                <th className="num">领料金额</th>
                <th className="num">退回金额</th>
                <th className="num">净用料成本</th>
              </tr>
            </thead>
            <tbody>
              {!usage || usage.rows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="empty-state">
                    暂无用料汇总。
                  </td>
                </tr>
              ) : (
                usage.rows.map((u) => (
                  <tr key={u.sku}>
                    <td className="mono">{u.sku}</td>
                    <td>{u.name || "—"}</td>
                    <td className="num">{u.planned}</td>
                    <td className="num">{u.issued}</td>
                    <td className="num">{u.returned}</td>
                    <td className="num" style={{ fontWeight: 700 }}>
                      {u.net_used}
                    </td>
                    <td className="num">{formatMoney(u.issued_cost)}</td>
                    <td className="num">{formatMoney(u.returned_cost)}</td>
                    <td className="num" style={{ fontWeight: 700, color: "var(--accent-primary)" }}>
                      {formatMoney(u.net_cost)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Reserve / Release Modal */}
      <Modal
        open={Boolean(resModal)}
        onClose={() => setResModal(null)}
        title={
          resModal
            ? `${resModal.action === "reserve" ? "预留元件" : "释放预留"} · ${resModal.row.sku}`
            : "预留操作"
        }
        footer={
          <>
            <button type="button" className="btn" onClick={() => setResModal(null)} disabled={resBusy}>
              取消
            </button>
            <button type="submit" form="res-form" className="btn btn-primary" disabled={resBusy}>
              {resBusy ? "提交中…" : "确认"}
            </button>
          </>
        }
      >
        {resModal && (
          <form id="res-form" onSubmit={handleReserveOrRelease} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div className="banner">
              本批待领 <strong className="mono">{resModal.row.remaining}</strong> · 本批已预留{" "}
              <strong className="mono">{resModal.row.reserved}</strong> · 全局可用{" "}
              <strong className="mono">{resModal.row.available}</strong>
            </div>
            {resErr && <div className="banner banner-danger">{resErr}</div>}
            <label className="field">
              <span className="field-label">
                {resModal.action === "reserve" ? "新增预留数量 *" : "释放预留数量 *"}
              </span>
              <input
                type="number"
                min={1}
                step={1}
                className="input mono"
                value={resQty}
                onChange={(e) => setResQty(e.target.value)}
                required
              />
            </label>
          </form>
        )}
      </Modal>

      {/* Single Issue Modal */}
      <Modal
        open={Boolean(issueModal)}
        onClose={() => setIssueModal(null)}
        title={issueModal ? `确认领料 · ${issueModal.sku}` : "领料"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setIssueModal(null)} disabled={issueBusy}>
              取消
            </button>
            <button type="submit" form="single-issue-form" className="btn btn-primary" disabled={issueBusy}>
              {issueBusy ? "出库记账中…" : "确认领料"}
            </button>
          </>
        }
      >
        {issueModal && (
          <form id="single-issue-form" onSubmit={handleSingleIssue} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div className="banner">
              优先兑现本批预留 (<strong className="mono">{issueModal.reserved}</strong>)，其余从全局可用 (
              <strong className="mono">{issueModal.available}</strong>) 扣除，最多可领{" "}
              <strong className="mono">{issueModal.reserved + issueModal.available}</strong> 颗。
            </div>
            {issueErr && <div className="banner banner-danger">{issueErr}</div>}
            <label className="field">
              <span className="field-label">本次实领数量 (颗) *</span>
              <input
                id="single-issue-qty"
                type="number"
                min={1}
                max={issueModal.reserved + issueModal.available}
                step={1}
                className="input mono"
                value={issueQty}
                onChange={(e) => {
                  setIssueQty(e.target.value);
                  setIssueKey(createIdempotencyKey());
                }}
                required
              />
            </label>
          </form>
        )}
      </Modal>

      {/* Return Modal */}
      <Modal
        open={Boolean(returnTarget)}
        onClose={() => setReturnTarget(null)}
        title={returnTarget ? `按原领料单退料 · ${returnTarget.sku}` : "退料"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setReturnTarget(null)} disabled={returnBusy}>
              取消
            </button>
            <button
              type="submit"
              form="return-form"
              className="btn btn-primary"
              disabled={returnBusy || returnMovements.length === 0}
            >
              {returnBusy ? "退库中…" : "确认按原单退回"}
            </button>
          </>
        }
      >
        <form id="return-form" onSubmit={handleReturn} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {returnErr && <div className="banner banner-danger">{returnErr}</div>}
          {returnMovements.length === 0 ? (
            <div className="empty-state">本批次该物料无可退回的领料流水。</div>
          ) : (
            <>
              <label className="field">
                <span className="field-label">选择原领料记录（按该笔出库时的原始单价退回）*</span>
                <select
                  className="select"
                  value={returnMovId}
                  onChange={(e) => {
                    setReturnMovId(Number(e.target.value));
                    setReturnKey(createIdempotencyKey());
                  }}
                >
                  {returnMovements.map((m) => (
                    <option key={m.id} value={m.id}>
                      流水 #{m.id} · {m.occurred_on} · 原领 {-m.quantity} 颗 · 单价 {formatMoney(m.unit_price)} · 可退 {m.returnable_quantity} 颗
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field-label">本次退回数量 (颗) *</span>
                <input
                  id="return-qty-input"
                  type="number"
                  min={1}
                  max={returnMovements.find((m) => m.id === returnMovId)?.returnable_quantity ?? undefined}
                  step={1}
                  className="input mono"
                  value={returnQty}
                  onChange={(e) => {
                    setReturnQty(e.target.value);
                    setReturnKey(createIdempotencyKey());
                  }}
                  required
                />
              </label>
            </>
          )}
        </form>
      </Modal>

      {/* Purchase Shortage Preview Modal */}
      <Modal
        open={purchasePreviewOpen}
        onClose={() => setPurchasePreviewOpen(false)}
        size="lg"
        title="采购缺口导出预览（含在途订单核对）"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setPurchasePreviewOpen(false)}>
              关闭
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void handleDownloadCsv()}>
              <Download size={14} />
              下载立创采购 CSV
            </button>
          </>
        }
      >
        {shortageRows.length === 0 ? (
          <div className="banner banner-success">
            当前库存与预留已完全满足本批次需求，本次无需采购！导出的 CSV 文件将仅包含表头。
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div className="banner banner-info">
              导出的 CSV 仅包含「立创商品编号、需购数量」两列（带 UTF-8 BOM）。下表同步展示每个缺口料号已订待收的在途数量，供下单前核对。
            </div>
            <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>立创商品编号</th>
                    <th>名称 / 型号</th>
                    <th className="num">需购数量</th>
                    <th className="num">已订待收 (在途)</th>
                  </tr>
                </thead>
                <tbody>
                  {shortageRows.map((r) => {
                    const part = partsBySku.get(r.sku);
                    return (
                      <tr key={r.sku}>
                        <td className="mono" style={{ fontWeight: 700 }}>
                          {r.sku}
                        </td>
                        <td>{part ? `${part.name} ${part.model}` : "库存未建档"}</td>
                        <td className="num" style={{ fontWeight: 700, color: "var(--status-warning)" }}>
                          {r.shortage}
                        </td>
                        <td className="num">{r.outstanding}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>

      {/* Edit Batch Sets / Snapshot Modal */}
      <Modal
        open={planEditOpen}
        onClose={() => setPlanEditOpen(false)}
        size="lg"
        title="修改制作批次计划"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setPlanEditOpen(false)} disabled={editBusy}>
              取消
            </button>
            <button type="submit" form="edit-batch-form" className="btn btn-primary" disabled={editBusy}>
              {editBusy ? "保存中…" : "确认更新批次"}
            </button>
          </>
        }
      >
        <form id="edit-batch-form" onSubmit={handleSavePlanEdit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {editErr && <div className="banner banner-danger">{editErr}</div>}
          {hasIssuedAny && (
            <div className="banner banner-warning">
              该批次已产生领料流水，BOM 快照与套数已锁定，仅支持修改批次名称。
            </div>
          )}
          <div className="form-grid">
            <label className="field">
              <span className="field-label">批次名称 *</span>
              <input className="input" value={editName} onChange={(e) => setEditName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">制板套数 *</span>
              <input
                type="number"
                min={1}
                step={1}
                className="input mono"
                disabled={hasIssuedAny}
                value={editSets}
                onChange={(e) => setEditSets(e.target.value)}
                required
              />
            </label>
          </div>
          <label className="field">
            <span className="field-label">版本内 BOM 快照</span>
            <select
              className="select"
              disabled={hasIssuedAny}
              value={editSnapId}
              onChange={(e) => setEditSnapId(Number(e.target.value))}
            >
              {versionSnapshots.map((s) => (
                <option key={s.id} value={s.id} disabled={s.issues.length > 0}>
                  #{s.id} · {s.scope} / {s.variant} ({s.parts.length} SKU
                  {s.issues.length > 0 ? " · 存在待核对项" : ""})
                </option>
              ))}
            </select>
          </label>
          {editDiff && (
            <div className="banner banner-info" style={{ flexDirection: "column", gap: "6px" }}>
              <strong>切换快照单板用量差异（将同步调整超额预留）：</strong>
              {editDiff.changes.length === 0 ? (
                <span>单板物料数量无变化。</span>
              ) : (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {editDiff.changes.map((c) => (
                    <Badge key={c.sku} tone="teal">
                      {c.sku}: {c.before} → {c.after}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          )}
        </form>
      </Modal>

      {/* Close / Cancel Batch Confirmation */}
      <Modal
        open={Boolean(endAction)}
        onClose={() => setEndAction(null)}
        title={endAction === "closed" ? "确认结束制作批次" : "确认取消制作批次"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setEndAction(null)} disabled={endBusy}>
              返回
            </button>
            <button
              type="button"
              id="btn-confirm-end-batch"
              className={`btn ${endAction === "cancelled" ? "btn-danger" : "btn-primary"}`}
              onClick={() => void handleEndBatch()}
              disabled={endBusy}
            >
              {endBusy ? "处理中…" : endAction === "closed" ? "确认结批" : "确认取消批次"}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          {endAction === "closed"
            ? "结束批次将自动释放该批次尚未领走的全部预留，并关闭采购导出与领退料入口；历史领退料与用料成本仍将永久保留。"
            : "取消批次将释放该批次剩余预留并退出备料缺口统计；已发生的领退料历史仍将保留。"}
        </p>
      </Modal>

      {/* Missing SKU Quick Creation */}
      <PartFormModal
        open={Boolean(newSkuPrefill)}
        onClose={() => setNewSkuPrefill(null)}
        initialSku={newSkuPrefill ?? ""}
        onSaved={() => void load()}
      />
    </div>
  );
}
