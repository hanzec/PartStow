import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  BarChart3,
  Cpu,
  Edit3,
  GitCompare,
  Layers,
  Play,
  Plus,
  Upload,
} from "lucide-react";
import { api, formatError } from "../api/client";
import type {
  AssetReport,
  BatchView,
  MovementView,
  PlanView,
  ProjectView,
  SnapshotDifference,
  SnapshotSummary,
  UsageReport,
  VersionView,
} from "../api/types";
import { BATCH_STATUS_META, formatMoney, formatSpendMap, MOVEMENT_KIND_META } from "../utils/format";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { AssetsPanel } from "../components/projects/AssetsPanel";
import { BomImportModal } from "../components/projects/BomImportModal";
import { SnapshotResolveModal } from "../components/projects/SnapshotResolveModal";
import { useToast } from "../components/ToastContext";

export function ProjectDetailPage() {
  const { projectId } = useParams();
  const id = Number(projectId);
  const navigate = useNavigate();
  const { pushToast } = useToast();

  const [project, setProject] = useState<ProjectView | null>(null);
  const [versions, setVersions] = useState<VersionView[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<"usage" | "bom" | "assets">("usage");

  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [assetSummary, setAssetSummary] = useState<AssetReport | null>(null);
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [batches, setBatches] = useState<BatchView[]>([]);
  const [allProjectBatches, setAllProjectBatches] = useState<BatchView[]>([]);

  // Usage filters
  const [usageBatchId, setUsageBatchId] = useState<string>("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  // Version Usage Comparison
  const [compareVerA, setCompareVerA] = useState<string>("");
  const [compareVerB, setCompareVerB] = useState<string>("");
  const [compareUsageA, setCompareUsageA] = useState<UsageReport | null>(null);
  const [compareUsageB, setCompareUsageB] = useState<UsageReport | null>(null);

  // Snapshot Diff
  const [diffBeforeId, setDiffBeforeId] = useState<string>("");
  const [diffAfterId, setDiffAfterId] = useState<string>("");
  const [snapDiff, setSnapDiff] = useState<SnapshotDifference | null>(null);

  // Drilldown modal
  const [drillSku, setDrillSku] = useState<{ sku: string; partId: number | null } | null>(null);
  const [drillMovements, setDrillMovements] = useState<MovementView[]>([]);
  const [drillBusy, setDrillBusy] = useState(false);

  // Modals
  const [editProjectOpen, setEditProjectOpen] = useState(false);
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editEda, setEditEda] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState("");

  const [newVerOpen, setNewVerOpen] = useState(false);
  const [verCode, setVerCode] = useState("");
  const [verDesc, setVerDesc] = useState("");
  const [verBusy, setVerBusy] = useState(false);
  const [verErr, setVerErr] = useState("");

  const [bomImportOpen, setBomImportOpen] = useState(false);
  const [resolveSnapId, setResolveSnapId] = useState<number | null>(null);

  // Material plan preview & create batch modal
  const [planSnap, setPlanSnap] = useState<SnapshotSummary | null>(null);
  const [planSets, setPlanSets] = useState("1");
  const [planBatchName, setPlanBatchName] = useState("制作批次");
  const [planResult, setPlanResult] = useState<PlanView | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [planErr, setPlanErr] = useState("");

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadBase = useCallback(async () => {
    if (!Number.isFinite(id)) return;
    setLoading(true);
    setError("");
    try {
      const [proj, vers, allBatches] = await Promise.all([
        api.getProject(id),
        api.listVersions(id),
        api.listBatches(),
      ]);
      setProject(proj);
      setVersions(vers);
      const verIds = new Set(vers.map((v) => v.id));
      setAllProjectBatches(allBatches.filter((b) => verIds.has(b.version_id)));
      if (vers.length >= 2) {
        setCompareVerA((prev) => prev || String(vers[0].id));
        setCompareVerB((prev) => prev || String(vers[1].id));
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  const loadScopedData = useCallback(async () => {
    if (!Number.isFinite(id)) return;
    try {
      const [useRep, assetRep] = await Promise.all([
        api.projectUsage(id, {
          version_id: selectedVersionId ?? undefined,
          batch_id: usageBatchId ? Number(usageBatchId) : undefined,
          date_from: dateFrom || undefined,
          date_to: dateTo || undefined,
        }),
        selectedVersionId ? api.versionAssets(id, selectedVersionId) : api.projectAssets(id),
      ]);
      setUsage(useRep);
      setAssetSummary(assetRep);
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  }, [id, selectedVersionId, usageBatchId, dateFrom, dateTo, pushToast]);

  useEffect(() => {
    void loadScopedData();
  }, [loadScopedData]);

  const effectiveBomVersionId = selectedVersionId ?? versions[0]?.id ?? null;

  const loadVersionBomAndBatches = useCallback(async () => {
    if (!effectiveBomVersionId) {
      setSnapshots([]);
      setBatches([]);
      return;
    }
    try {
      const [snaps, batList] = await Promise.all([
        api.listSnapshots(id, effectiveBomVersionId),
        api.listBatches({ version_id: effectiveBomVersionId }),
      ]);
      setSnapshots(snaps);
      setBatches(batList);
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  }, [id, effectiveBomVersionId, pushToast]);

  useEffect(() => {
    void loadVersionBomAndBatches();
  }, [loadVersionBomAndBatches]);

  const runVersionCompare = async () => {
    if (!compareVerA || !compareVerB) return;
    try {
      const [a, b] = await Promise.all([
        api.projectUsage(id, { version_id: Number(compareVerA) }),
        api.projectUsage(id, { version_id: Number(compareVerB) }),
      ]);
      setCompareUsageA(a);
      setCompareUsageB(b);
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  };

  const runSnapshotDiff = async () => {
    if (!diffBeforeId || !diffAfterId) return;
    try {
      setSnapDiff(await api.compareSnapshots(Number(diffBeforeId), Number(diffAfterId)));
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  };

  const openDrilldown = async (sku: string, partId: number | null) => {
    setDrillSku({ sku, partId });
    setDrillMovements([]);
    if (!partId) return;
    setDrillBusy(true);
    try {
      const allowedBatchIds = new Set(
        allProjectBatches
          .filter((b) => {
            if (usageBatchId) return b.id === Number(usageBatchId);
            if (selectedVersionId) return b.version_id === selectedVersionId;
            return true;
          })
          .map((b) => b.id),
      );
      const list = await api.partMovements(partId, {
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
      });
      setDrillMovements(
        list.filter(
          (m) => m.batch_id !== null && allowedBatchIds.has(m.batch_id) && (m.kind === "issue" || m.kind === "return"),
        ),
      );
    } catch (err) {
      pushToast(formatError(err), "error");
    } finally {
      setDrillBusy(false);
    }
  };

  const handleSaveProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setEditBusy(true);
    setEditErr("");
    try {
      const updated = await api.updateProject(project.id, {
        name: editName.trim(),
        description: editDesc.trim(),
        eda_project: editEda.trim() || null,
      });
      setProject(updated);
      setEditProjectOpen(false);
      pushToast("已保存项目设置", "success");
    } catch (err) {
      setEditErr(formatError(err));
    } finally {
      setEditBusy(false);
    }
  };

  const handleCreateVersion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verCode.trim()) {
      setVerErr("请填写版本代号（如 Rev A）。");
      return;
    }
    setVerBusy(true);
    setVerErr("");
    try {
      const created = await api.createVersion(id, { code: verCode.trim(), description: verDesc.trim() });
      setSelectedVersionId(created.id);
      await loadBase();
      pushToast(`已创建版本 ${created.code}`, "success");
      setNewVerOpen(false);
      setVerCode("");
      setVerDesc("");
    } catch (err) {
      setVerErr(formatError(err));
    } finally {
      setVerBusy(false);
    }
  };

  const runPlanPreview = async () => {
    if (!planSnap) return;
    const sets = Number(planSets);
    if (!Number.isInteger(sets) || sets <= 0) {
      setPlanErr("制板套数须为正整数。");
      return;
    }
    setPlanBusy(true);
    setPlanErr("");
    try {
      setPlanResult(await api.previewMaterialPlan({ snapshot_id: planSnap.id, sets }));
    } catch (err) {
      setPlanErr(formatError(err));
    } finally {
      setPlanBusy(false);
    }
  };

  const handleCreateBatch = async () => {
    if (!planSnap) return;
    const sets = Number(planSets);
    if (!Number.isInteger(sets) || sets <= 0) {
      setPlanErr("制板套数须为正整数。");
      return;
    }
    setPlanBusy(true);
    setPlanErr("");
    try {
      const created = await api.createBatch({
        version_id: planSnap.version_id,
        snapshot_id: planSnap.id,
        sets,
        name: planBatchName.trim() || "制作批次",
      });
      pushToast(`已创建制作批次「${created.name}」`, "success");
      setPlanSnap(null);
      navigate(`/batches/${created.id}`);
    } catch (err) {
      setPlanErr(formatError(err));
    } finally {
      setPlanBusy(false);
    }
  };

  const versionMap = useMemo(() => new Map(versions.map((v) => [v.id, v])), [versions]);
  const batchMap = useMemo(() => new Map(allProjectBatches.map((b) => [b.id, b])), [allProjectBatches]);

  const comparedSkus = useMemo(() => {
    if (!compareUsageA || !compareUsageB) return [];
    const mapA = new Map(compareUsageA.rows.map((r) => [r.sku, r]));
    const mapB = new Map(compareUsageB.rows.map((r) => [r.sku, r]));
    const allSkus = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort();
    return allSkus.map((sku) => ({
      sku,
      a: mapA.get(sku),
      b: mapB.get(sku),
    }));
  }, [compareUsageA, compareUsageB]);

  if (loading && !project) {
    return <div className="empty-state">正在加载项目档案…</div>;
  }

  if (error || !project) {
    return (
      <div>
        <div className="banner banner-danger">{error || "未找到该项目。"}</div>
        <Link to="/projects" className="btn" style={{ marginTop: "12px" }}>
          <ArrowLeft size={14} />
          返回项目列表
        </Link>
      </div>
    );
  }

  const activeBomVersion = effectiveBomVersionId ? versionMap.get(effectiveBomVersionId) : undefined;

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <div className="breadcrumbs">
            <Link to="/projects">项目与版本</Link>
            <span>/</span>
            <span>{project.name}</span>
          </div>
          <h1 className="page-title">
            <span>{project.name}</span>
            {project.eda_project && <Badge tone="teal">EDA: {project.eda_project}</Badge>}
          </h1>
          {project.description && <p className="page-subtitle">{project.description}</p>}
        </div>

        <div className="page-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setEditName(project.name);
              setEditDesc(project.description);
              setEditEda(project.eda_project ?? "");
              setEditErr("");
              setEditProjectOpen(true);
            }}
          >
            <Edit3 size={14} />
            编辑项目 / 绑定 EDA
          </button>
          <button
            type="button"
            id="btn-new-version"
            className="btn btn-primary"
            onClick={() => {
              setVerCode("");
              setVerDesc("");
              setVerErr("");
              setNewVerOpen(true);
            }}
          >
            <Plus size={14} />
            新建版本
          </button>
        </div>
      </div>

      {/* Version Selector Bar */}
      <div className="sheet" style={{ marginBottom: "16px" }}>
        <div className="toolbar">
          <div className="toolbar-group">
            <span style={{ fontSize: "12.5px", fontWeight: 700, color: "var(--ink-secondary)" }}>
              项目版本视角：
            </span>
            <button
              type="button"
              className={`btn btn-sm ${selectedVersionId === null ? "btn-primary" : ""}`}
              onClick={() => {
                setSelectedVersionId(null);
                setUsageBatchId("");
              }}
            >
              全部版本汇总 ({versions.length})
            </button>
            {versions.map((v) => (
              <button
                key={v.id}
                type="button"
                className={`btn btn-sm mono ${selectedVersionId === v.id ? "btn-primary" : ""}`}
                onClick={() => {
                  setSelectedVersionId(v.id);
                  setUsageBatchId("");
                }}
              >
                {v.code}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Subtotals Strip: Strictly Separate Component Net Cost & Asset Spend */}
      <section className="ledger-strip">
        <div className="ledger-cell">
          <div className="ledger-label">
            {selectedVersionId ? `${versionMap.get(selectedVersionId)?.code} 元件净用料成本` : "项目累计元件净用料成本"}
          </div>
          <div className="ledger-value accent">{usage ? formatMoney(usage.net_cost) : "—"}</div>
          <div className="ledger-sub">仅按元件领退料实发计价汇总</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">
            {selectedVersionId ? `${versionMap.get(selectedVersionId)?.code} 资产购置支出小计` : "项目资产购置总支出"}
          </div>
          <div className="ledger-value">
            {assetSummary ? formatSpendMap(assetSummary.spend_minor_by_currency) : "—"}
          </div>
          <div className="ledger-sub">PCB 打样与钢网（独立小计）</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">涉及元件 SKU</div>
          <div className="ledger-value">{usage ? usage.rows.length : "—"}</div>
          <div className="ledger-sub">包含计划及已用料料号</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">版本数 / 制作批次</div>
          <div className="ledger-value">
            {versions.length} / {allProjectBatches.length}
          </div>
          <div className="ledger-sub">当前项目总计</div>
        </div>
      </section>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${activeTab === "usage" ? "active" : ""}`}
          onClick={() => setActiveTab("usage")}
        >
          <BarChart3 size={15} />
          用料与成本统计
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "bom" ? "active" : ""}`}
          onClick={() => setActiveTab("bom")}
        >
          <Cpu size={15} />
          BOM 快照与制作批次
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === "assets" ? "active" : ""}`}
          onClick={() => setActiveTab("assets")}
        >
          <Layers size={15} />
          PCB 打样与钢网资产
        </button>
      </div>

      {/* Tab 1: Usage & Cost + Version Comparison */}
      {activeTab === "usage" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <section className="sheet">
            <div className="toolbar">
              <div className="toolbar-group">
                <h2 className="sheet-title">
                  {selectedVersionId
                    ? `${versionMap.get(selectedVersionId)?.code} 实际用料及固化成本`
                    : "全项目汇总用料明细"}
                </h2>
                <select
                  className="select input-sm"
                  style={{ width: "auto" }}
                  value={usageBatchId}
                  onChange={(e) => setUsageBatchId(e.target.value)}
                >
                  <option value="">全部制作批次</option>
                  {allProjectBatches
                    .filter((b) => selectedVersionId === null || b.version_id === selectedVersionId)
                    .map((b) => (
                      <option key={b.id} value={b.id}>
                        #{b.id} {b.name} ({versionMap.get(b.version_id)?.code})
                      </option>
                    ))}
                </select>
                <input
                  type="date"
                  className="input input-sm"
                  style={{ width: "auto" }}
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  aria-label="领用开始日期"
                />
                <span>至</span>
                <input
                  type="date"
                  className="input input-sm"
                  style={{ width: "auto" }}
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  aria-label="领用结束日期"
                />
              </div>
            </div>

            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>C 编号</th>
                    <th>元件名称</th>
                    <th className="num">计划用量</th>
                    <th className="num">累计领料</th>
                    <th className="num">累计退料</th>
                    <th className="num">净用量</th>
                    <th className="num">领料金额</th>
                    <th className="num">退回金额</th>
                    <th className="num">净用料成本</th>
                    <th style={{ textAlign: "right" }}>追溯</th>
                  </tr>
                </thead>
                <tbody>
                  {!usage || usage.rows.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="empty-state">
                        当前筛选范围内尚无 BOM 计划或领退料记录。
                      </td>
                    </tr>
                  ) : (
                    usage.rows.map((row) => (
                      <tr key={row.sku}>
                        <td>
                          {row.part_id ? (
                            <Link to={`/parts/${row.part_id}`} className="sku-chip" style={{ textDecoration: "none" }}>
                              {row.sku}
                            </Link>
                          ) : (
                            <span className="sku-chip">{row.sku}</span>
                          )}
                        </td>
                        <td>{row.name || "—"}</td>
                        <td className="num">{row.planned}</td>
                        <td className="num">{row.issued}</td>
                        <td className="num">{row.returned}</td>
                        <td className="num" style={{ fontWeight: 700 }}>
                          {row.net_used}
                        </td>
                        <td className="num">{formatMoney(row.issued_cost)}</td>
                        <td className="num">{formatMoney(row.returned_cost)}</td>
                        <td className="num" style={{ fontWeight: 700, color: "var(--accent-primary)" }}>
                          {formatMoney(row.net_cost)}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!row.part_id}
                            onClick={() => void openDrilldown(row.sku, row.part_id)}
                          >
                            下钻流水
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Version Usage Comparison */}
          {versions.length >= 2 && (
            <section className="sheet">
              <div className="sheet-header">
                <h2 className="sheet-title">
                  <GitCompare size={16} />
                  按版本对比用料与成本
                </h2>
                <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                  <select
                    className="select input-sm mono"
                    style={{ width: "auto" }}
                    value={compareVerA}
                    onChange={(e) => setCompareVerA(e.target.value)}
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.code}
                      </option>
                    ))}
                  </select>
                  <span>vs</span>
                  <select
                    className="select input-sm mono"
                    style={{ width: "auto" }}
                    value={compareVerB}
                    onChange={(e) => setCompareVerB(e.target.value)}
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.code}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => void runVersionCompare()}>
                    开始对比
                  </button>
                </div>
              </div>
              {compareUsageA && compareUsageB && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>C 编号</th>
                        <th className="num">{versionMap.get(Number(compareVerA))?.code} 净用量 / 成本</th>
                        <th className="num">{versionMap.get(Number(compareVerB))?.code} 净用量 / 成本</th>
                        <th className="num">净用量差异</th>
                      </tr>
                    </thead>
                    <tbody>
                      {comparedSkus.map(({ sku, a, b }) => {
                        const qtyA = a?.net_used ?? 0;
                        const qtyB = b?.net_used ?? 0;
                        const delta = qtyB - qtyA;
                        return (
                          <tr key={sku}>
                            <td className="mono">{sku}</td>
                            <td className="num">
                              {qtyA} 颗 · {formatMoney(a?.net_cost ?? "0")}
                            </td>
                            <td className="num">
                              {qtyB} 颗 · {formatMoney(b?.net_cost ?? "0")}
                            </td>
                            <td className="num">
                              <Badge tone={delta > 0 ? "warning" : delta < 0 ? "success" : "neutral"}>
                                {delta > 0 ? `+${delta}` : delta}
                              </Badge>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* Tab 2: BOM Snapshots & Batches */}
      {activeTab === "bom" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {versions.length === 0 ? (
            <div className="banner banner-warning">
              <span>该项目尚无版本，请先点击右上角「新建版本」后再上传 BOM 快照。</span>
            </div>
          ) : (
            <>
              <section className="sheet">
                <div className="sheet-header">
                  <h2 className="sheet-title">
                    <Cpu size={16} />
                    {activeBomVersion?.code} · BOM 快照 ({snapshots.length})
                  </h2>
                  <button
                    type="button"
                    id="btn-import-bom"
                    className="btn btn-primary btn-sm"
                    onClick={() => setBomImportOpen(true)}
                  >
                    <Upload size={14} />
                    导入 BOM CSV
                  </button>
                </div>

                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>快照 ID</th>
                        <th>设计范围 / 装配变体</th>
                        <th>来源工程</th>
                        <th>上游快照</th>
                        <th className="num">有效 SKU 数</th>
                        <th>待核对项</th>
                        <th style={{ textAlign: "right" }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshots.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="empty-state">
                            该版本尚无 BOM 快照，可通过 EasyEDA Pro 插件同步或在右上角导入 BOM CSV。
                          </td>
                        </tr>
                      ) : (
                        snapshots.map((snap) => (
                          <tr key={snap.id} className={snap.issues.length > 0 ? "row-warn" : ""}>
                            <td className="mono">#{snap.id}</td>
                            <td>
                              <strong>{snap.scope}</strong> · <Badge>{snap.variant}</Badge>
                            </td>
                            <td className="mono">{snap.editor_project || "网页导入"}</td>
                            <td className="mono">{snap.parent_id ? `#${snap.parent_id}` : "—"}</td>
                            <td className="num">{snap.parts.length}</td>
                            <td>
                              {snap.issues.length === 0 ? (
                                <Badge tone="success">已核对就绪</Badge>
                              ) : (
                                <Badge tone="danger">{snap.issues.length} 项待核对</Badge>
                              )}
                            </td>
                            <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                              <div style={{ display: "inline-flex", gap: "6px" }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => setResolveSnapId(snap.id)}
                                >
                                  {snap.issues.length > 0 ? "修复待核对项" : "查看行明细"}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={snap.issues.length > 0}
                                  title={snap.issues.length > 0 ? "请先修复所有待核对行" : "按此快照测算备料并创建制作批次"}
                                  onClick={() => {
                                    setPlanSnap(snap);
                                    setPlanSets("1");
                                    setPlanBatchName(`${activeBomVersion?.code ?? ""} 制作批次`.trim());
                                    setPlanResult(null);
                                    setPlanErr("");
                                  }}
                                >
                                  <Play size={13} />
                                  备料与开批
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Snapshot Diff Tool */}
              {snapshots.length >= 2 && (
                <section className="sheet">
                  <div className="sheet-header">
                    <h2 className="sheet-title">
                      <GitCompare size={15} />
                      BOM 快照差异对比
                    </h2>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                      <select
                        className="select input-sm mono"
                        style={{ width: "auto" }}
                        value={diffBeforeId}
                        onChange={(e) => setDiffBeforeId(e.target.value)}
                      >
                        <option value="">选择旧快照…</option>
                        {snapshots.map((s) => (
                          <option key={s.id} value={s.id}>
                            #{s.id} ({s.variant})
                          </option>
                        ))}
                      </select>
                      <span>→</span>
                      <select
                        className="select input-sm mono"
                        style={{ width: "auto" }}
                        value={diffAfterId}
                        onChange={(e) => setDiffAfterId(e.target.value)}
                      >
                        <option value="">选择新快照…</option>
                        {snapshots.map((s) => (
                          <option key={s.id} value={s.id}>
                            #{s.id} ({s.variant})
                          </option>
                        ))}
                      </select>
                      <button type="button" className="btn btn-sm" onClick={() => void runSnapshotDiff()}>
                        比较差异
                      </button>
                    </div>
                  </div>
                  {snapDiff && (
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>C 编号</th>
                            <th className="num">旧快照 #{snapDiff.before_id}</th>
                            <th className="num">新快照 #{snapDiff.after_id}</th>
                            <th className="num">单板变化</th>
                          </tr>
                        </thead>
                        <tbody>
                          {snapDiff.changes.length === 0 ? (
                            <tr>
                              <td colSpan={4} className="empty-state">
                                两个快照汇总后的单板有效物料完全一致。
                              </td>
                            </tr>
                          ) : (
                            snapDiff.changes.map((c) => {
                              const d = c.after - c.before;
                              return (
                                <tr key={c.sku}>
                                  <td className="mono">{c.sku}</td>
                                  <td className="num">{c.before}</td>
                                  <td className="num">{c.after}</td>
                                  <td className="num">
                                    <Badge tone={d > 0 ? "warning" : "success"}>{d > 0 ? `+${d}` : d}</Badge>
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}

              {/* Batches under this version */}
              <section className="sheet">
                <div className="sheet-header">
                  <h2 className="sheet-title">{activeBomVersion?.code} · 制作批次 ({batches.length})</h2>
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>批次 ID</th>
                        <th>批次名称</th>
                        <th>绑定快照</th>
                        <th className="num">制板套数</th>
                        <th>状态</th>
                        <th style={{ textAlign: "right" }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batches.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="empty-state">
                            该版本尚未开立制作批次，可在上方任一已就绪快照点击「备料与开批」。
                          </td>
                        </tr>
                      ) : (
                        batches.map((b) => {
                          const meta = BATCH_STATUS_META[b.status] ?? { label: b.status, tone: "neutral" as const };
                          return (
                            <tr key={b.id}>
                              <td className="mono">#{b.id}</td>
                              <td>
                                <Link to={`/batches/${b.id}`} style={{ fontWeight: 700 }}>
                                  {b.name}
                                </Link>
                              </td>
                              <td className="mono">快照 #{b.snapshot_id}</td>
                              <td className="num">{b.sets}</td>
                              <td>
                                <Badge tone={meta.tone}>{meta.label}</Badge>
                              </td>
                              <td style={{ textAlign: "right" }}>
                                <Link to={`/batches/${b.id}`} className="btn btn-sm btn-primary">
                                  进入领退料工作台
                                </Link>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {/* Tab 3: Assets */}
      {activeTab === "assets" && (
        <AssetsPanel projectId={id} versions={versions} selectedVersionId={selectedVersionId} />
      )}

      {/* Modals */}
      <Modal
        open={editProjectOpen}
        onClose={() => setEditProjectOpen(false)}
        title="编辑项目信息与 EasyEDA 绑定"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setEditProjectOpen(false)} disabled={editBusy}>
              取消
            </button>
            <button type="submit" form="edit-project-form" className="btn btn-primary" disabled={editBusy}>
              {editBusy ? "保存中…" : "保存修改"}
            </button>
          </>
        }
      >
        <form id="edit-project-form" onSubmit={handleSaveProject} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {editErr && <div className="banner banner-danger">{editErr}</div>}
          <label className="field">
            <span className="field-label">项目名称 *</span>
            <input className="input" value={editName} onChange={(e) => setEditName(e.target.value)} required />
          </label>
          <label className="field">
            <span className="field-label">EasyEDA Pro 工程标识</span>
            <input
              className="input mono"
              value={editEda}
              onChange={(e) => setEditEda(e.target.value)}
              placeholder="留空解除绑定"
            />
          </label>
          <label className="field">
            <span className="field-label">项目说明</span>
            <textarea className="textarea" rows={3} value={editDesc} onChange={(e) => setEditDesc(e.target.value)} />
          </label>
        </form>
      </Modal>

      <Modal
        open={newVerOpen}
        onClose={() => setNewVerOpen(false)}
        title="新建项目版本"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setNewVerOpen(false)} disabled={verBusy}>
              取消
            </button>
            <button type="submit" form="new-version-form" className="btn btn-primary" disabled={verBusy}>
              {verBusy ? "创建中…" : "创建版本"}
            </button>
          </>
        }
      >
        <form id="new-version-form" onSubmit={handleCreateVersion} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {verErr && <div className="banner banner-danger">{verErr}</div>}
          <label className="field">
            <span className="field-label">版本号 / 代号 (项目内唯一) *</span>
            <input
              id="version-code-input"
              className="input mono"
              value={verCode}
              onChange={(e) => setVerCode(e.target.value)}
              placeholder="例如 Rev A / Rev B"
              required
            />
          </label>
          <label className="field">
            <span className="field-label">版本变更说明</span>
            <textarea
              className="textarea"
              rows={2}
              value={verDesc}
              onChange={(e) => setVerDesc(e.target.value)}
              placeholder="例如 修复电源纹波，更换 LDO 封装"
            />
          </label>
        </form>
      </Modal>

      {activeBomVersion && (
        <BomImportModal
          open={bomImportOpen}
          onClose={() => setBomImportOpen(false)}
          projectId={id}
          versionId={activeBomVersion.id}
          versionCode={activeBomVersion.code}
          edaProject={project.eda_project}
          onImported={() => void loadVersionBomAndBatches()}
        />
      )}

      <SnapshotResolveModal
        open={Boolean(resolveSnapId)}
        onClose={() => setResolveSnapId(null)}
        snapshotId={resolveSnapId}
        onResolved={() => void loadVersionBomAndBatches()}
      />

      {/* Material Preview + Batch Create Modal */}
      <Modal
        open={Boolean(planSnap)}
        onClose={() => setPlanSnap(null)}
        size="lg"
        title={planSnap ? `备料测算与开立制作批次 · 快照 #${planSnap.id}` : "备料测算"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setPlanSnap(null)} disabled={planBusy}>
              取消
            </button>
            <button type="button" className="btn" onClick={() => void runPlanPreview()} disabled={planBusy}>
              测算备料缺口
            </button>
            <button
              type="button"
              id="btn-confirm-create-batch"
              className="btn btn-primary"
              onClick={() => void handleCreateBatch()}
              disabled={planBusy}
            >
              {planBusy ? "创建中…" : "确认创建制作批次"}
            </button>
          </>
        }
      >
        {planSnap && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {planErr && <div className="banner banner-danger">{planErr}</div>}
            <div className="form-grid">
              <label className="field">
                <span className="field-label">制板套数 *</span>
                <input
                  id="plan-sets-input"
                  type="number"
                  min={1}
                  step={1}
                  className="input mono"
                  value={planSets}
                  onChange={(e) => setPlanSets(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">制作批次名称 *</span>
                <input
                  id="plan-batch-name-input"
                  className="input"
                  value={planBatchName}
                  onChange={(e) => setPlanBatchName(e.target.value)}
                />
              </label>
            </div>

            {planResult && (
              <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>C 编号</th>
                      <th className="num">单板用量</th>
                      <th className="num">总计划</th>
                      <th className="num">全局可用</th>
                      <th className="num">在途待收</th>
                      <th className="num">需购缺口</th>
                    </tr>
                  </thead>
                  <tbody>
                    {planResult.rows.map((r) => (
                      <tr key={r.sku} className={r.shortage > 0 ? "row-warn" : ""}>
                        <td className="mono">{r.sku}</td>
                        <td className="num">{r.per_board}</td>
                        <td className="num">{r.planned}</td>
                        <td className="num">{r.available}</td>
                        <td className="num">{r.outstanding}</td>
                        <td className="num">
                          {r.shortage > 0 ? <Badge tone="warning">{r.shortage}</Badge> : <Badge tone="success">0</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Usage Movement Drilldown Modal */}
      <Modal
        open={Boolean(drillSku)}
        onClose={() => setDrillSku(null)}
        size="lg"
        title={drillSku ? `用料原始流水追溯 · ${drillSku.sku}` : "流水追溯"}
      >
        {drillBusy ? (
          <div className="empty-state">正在加载领退料明细…</div>
        ) : drillMovements.length === 0 ? (
          <div className="empty-state">当前筛选范围内无领料或退料流水。</div>
        ) : (
          <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>流水 ID</th>
                  <th>业务日期</th>
                  <th>类型</th>
                  <th>版本 / 批次</th>
                  <th className="num">数量</th>
                  <th className="num">固化单价</th>
                  <th className="num">流水金额</th>
                  <th>操作者</th>
                </tr>
              </thead>
              <tbody>
                {drillMovements.map((m) => {
                  const meta = MOVEMENT_KIND_META[m.kind] ?? { label: m.kind, tone: "neutral" as const };
                  const batch = m.batch_id ? batchMap.get(m.batch_id) : undefined;
                  const ver = m.version_id ? versionMap.get(m.version_id) : undefined;
                  return (
                    <tr key={m.id}>
                      <td className="mono">#{m.id}</td>
                      <td className="mono">{m.occurred_on}</td>
                      <td>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </td>
                      <td>
                        <span className="mono">{ver?.code ?? ""}</span> /{" "}
                        {m.batch_id ? (
                          <Link to={`/batches/${m.batch_id}`}>{batch?.name ?? `批次 #${m.batch_id}`}</Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="num">{m.quantity}</td>
                      <td className="num">{formatMoney(m.unit_price)}</td>
                      <td className="num">{formatMoney(m.amount)}</td>
                      <td className="mono">{m.actor}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </div>
  );
}
