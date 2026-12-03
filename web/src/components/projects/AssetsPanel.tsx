import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Layers, PackagePlus, Plus, Share2, Trash2, Wrench } from "lucide-react";
import { api, createIdempotencyKey, formatError } from "../../api/client";
import type { AssetDetails, AssetInfo, AssetReport, BatchView, VersionView } from "../../api/types";
import {
  ASSET_MOVEMENT_LABELS,
  formatDateTime,
  formatMinor,
  formatSpendMap,
  parseMajorToMinor,
} from "../../utils/format";
import { Badge } from "../Badge";
import { Modal } from "../Modal";
import { useToast } from "../ToastContext";

interface AssetsPanelProps {
  projectId: number;
  versions: VersionView[];
  selectedVersionId: number | null;
}

export function AssetsPanel({ projectId, versions, selectedVersionId }: AssetsPanelProps) {
  const { pushToast } = useToast();
  const [report, setReport] = useState<AssetReport | null>(null);
  const [batches, setBatches] = useState<BatchView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Create Asset Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createVersionId, setCreateVersionId] = useState<number>(0);
  const [sku, setSku] = useState("");
  const [kind, setKind] = useState<"pcb" | "stencil">("pcb");
  const [name, setName] = useState("");
  const [spec, setSpec] = useState("");
  const [loc, setLoc] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState("");

  // Receive Asset Modal
  const [receiveTarget, setReceiveTarget] = useState<AssetInfo | null>(null);
  const [recQty, setRecQty] = useState("5");
  const [recPaidMajor, setRecPaidMajor] = useState("50.00");
  const [recCurrency, setRecCurrency] = useState("CNY");
  const [recSupplier, setRecSupplier] = useState("嘉立创");
  const [recOrderRef, setRecOrderRef] = useState("");
  const [recDate, setRecDate] = useState("");
  const [recKey, setRecKey] = useState(createIdempotencyKey());
  const [recBusy, setRecBusy] = useState(false);
  const [recErr, setRecErr] = useState("");

  // Use Asset Modal
  const [useTarget, setUseTarget] = useState<AssetInfo | null>(null);
  const [useBatchId, setUseBatchId] = useState("");
  const [useQty, setUseQty] = useState("1");
  const [useBusy, setUseBusy] = useState(false);
  const [useErr, setUseErr] = useState("");

  // Stencil Versions Modal
  const [scopeTarget, setScopeTarget] = useState<AssetInfo | null>(null);
  const [scopeVersionIds, setScopeVersionIds] = useState<number[]>([]);
  const [scopeBusy, setScopeBusy] = useState(false);
  const [scopeErr, setScopeErr] = useState("");

  // Scrap Modal
  const [scrapTarget, setScrapTarget] = useState<AssetInfo | null>(null);
  const [scrapQty, setScrapQty] = useState("1");
  const [scrapReason, setScrapReason] = useState("");
  const [scrapBusy, setScrapBusy] = useState(false);
  const [scrapErr, setScrapErr] = useState("");

  // Details Modal
  const [detailAsset, setDetailAsset] = useState<AssetDetails | null>(null);

  const versionMap = new Map(versions.map((v) => [v.id, v]));

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [rep, openBatches] = await Promise.all([
        selectedVersionId
          ? api.versionAssets(projectId, selectedVersionId)
          : api.projectAssets(projectId),
        api.listBatches({ status: "open" }),
      ]);
      setReport(rep);
      const versionIds = new Set(versions.map((v) => v.id));
      setBatches(openBatches.filter((b) => versionIds.has(b.version_id)));
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [projectId, selectedVersionId, versions]);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreateModal = () => {
    setCreateVersionId(selectedVersionId ?? versions[0]?.id ?? 0);
    setSku("");
    setKind("pcb");
    setName("");
    setSpec("");
    setLoc("");
    setCreateErr("");
    setCreateOpen(true);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createVersionId) {
      setCreateErr("请先创建项目版本后再登记资产。");
      return;
    }
    setCreateBusy(true);
    setCreateErr("");
    try {
      const created = await api.createAsset(projectId, createVersionId, {
        sku: sku.trim().toUpperCase(),
        kind,
        name: name.trim(),
        specification: spec.trim(),
        location: loc.trim(),
      });
      pushToast(`已建立资产 SKU：${created.sku}`, "success");
      setCreateOpen(false);
      await load();
    } catch (err) {
      setCreateErr(formatError(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const handleReceive = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!receiveTarget) return;
    const qty = Number(recQty);
    const minor = parseMajorToMinor(recPaidMajor);
    if (!Number.isInteger(qty) || qty <= 0) {
      setRecErr("收货数量须为正整数。");
      return;
    }
    if (minor === null || minor < 0) {
      setRecErr("请输入合法的实付金额（最多两位小数，如 50.00）。");
      return;
    }
    setRecBusy(true);
    setRecErr("");
    try {
      await api.receiveAsset(
        receiveTarget.id,
        {
          quantity: qty,
          paid_minor: minor,
          currency: recCurrency.trim().toUpperCase() || "CNY",
          supplier: recSupplier.trim(),
          order_ref: recOrderRef.trim(),
          received_on: recDate || null,
        },
        recKey,
      );
      pushToast(`已登记 ${receiveTarget.sku} 收货 +${qty} ${receiveTarget.unit}`, "success");
      setReceiveTarget(null);
      await load();
    } catch (err) {
      setRecErr(formatError(err));
    } finally {
      setRecBusy(false);
    }
  };

  const openUseModal = (asset: AssetInfo) => {
    const eligible = batches.filter((b) =>
      asset.kind === "pcb"
        ? b.version_id === asset.purchase_version_id
        : selectedVersionId
          ? b.version_id === selectedVersionId
          : true,
    );
    setUseTarget(asset);
    setUseBatchId(eligible[0] ? String(eligible[0].id) : "");
    setUseQty("1");
    setUseErr("");
  };

  const handleUse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!useTarget || !useBatchId) {
      setUseErr("请选择一个进行中的制作批次。");
      return;
    }
    const qty = Number(useQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      setUseErr("数量或次数须为正整数。");
      return;
    }
    setUseBusy(true);
    setUseErr("");
    try {
      await api.useAsset(useTarget.id, {
        batch_id: Number(useBatchId),
        quantity: qty,
      });
      pushToast(
        useTarget.kind === "pcb"
          ? `已从 ${useTarget.sku} 领用 ${qty} 片裸板`
          : `已登记钢网 ${useTarget.sku} 使用 ${qty} 次`,
        "success",
      );
      setUseTarget(null);
      await load();
    } catch (err) {
      setUseErr(formatError(err));
    } finally {
      setUseBusy(false);
    }
  };

  const openScopeModal = async (asset: AssetInfo) => {
    setScopeTarget(asset);
    setScopeErr("");
    try {
      const det = await api.getAsset(asset.id);
      setScopeVersionIds(det.applicable_version_ids);
    } catch (err) {
      setScopeErr(formatError(err));
    }
  };

  const handleSaveScope = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scopeTarget) return;
    if (scopeVersionIds.length === 0) {
      setScopeErr("请至少选择一个适用版本。");
      return;
    }
    setScopeBusy(true);
    setScopeErr("");
    try {
      await api.setStencilVersions(scopeTarget.id, scopeVersionIds);
      pushToast(`已更新钢网 ${scopeTarget.sku} 的适用版本`, "success");
      setScopeTarget(null);
      await load();
    } catch (err) {
      setScopeErr(formatError(err));
    } finally {
      setScopeBusy(false);
    }
  };

  const handleScrap = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scrapTarget) return;
    const qty = Number(scrapQty);
    if (!Number.isInteger(qty) || qty <= 0 || !scrapReason.trim()) {
      setScrapErr("请填写正整数报废数量和报废原因。");
      return;
    }
    setScrapBusy(true);
    setScrapErr("");
    try {
      await api.scrapAsset(scrapTarget.id, { quantity: qty, reason: scrapReason.trim() });
      pushToast(`已登记 ${scrapTarget.sku} 报废 ${qty} ${scrapTarget.unit}`, "success");
      setScrapTarget(null);
      await load();
    } catch (err) {
      setScrapErr(formatError(err));
    } finally {
      setScrapBusy(false);
    }
  };

  const openDetails = async (assetId: number) => {
    try {
      setDetailAsset(await api.getAsset(assetId));
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  };

  const renderAssetTable = (list: AssetInfo[], emptyText: string, isSharedStencils = false) => (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>资产编号 (SKU)</th>
            <th>类别</th>
            <th>名称 / 规格</th>
            <th>购置版本</th>
            <th>存放位置</th>
            <th className="num">结存</th>
            <th className="num">购置支出</th>
            <th style={{ textAlign: "right" }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {list.length === 0 ? (
            <tr>
              <td colSpan={8} className="empty-state">
                {emptyText}
              </td>
            </tr>
          ) : (
            list.map((asset) => {
              const buyVer = versionMap.get(asset.purchase_version_id);
              const crossVersion = selectedVersionId !== null && asset.purchase_version_id !== selectedVersionId;
              return (
                <tr key={asset.id}>
                  <td>
                    <button
                      type="button"
                      className="sku-chip"
                      style={{ border: "none", cursor: "pointer" }}
                      onClick={() => void openDetails(asset.id)}
                    >
                      {asset.sku}
                    </button>
                  </td>
                  <td>
                    <Badge tone={asset.kind === "pcb" ? "teal" : "info"}>
                      {asset.kind === "pcb" ? "PCB 打样" : "钢网"}
                    </Badge>
                  </td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{asset.name}</div>
                    <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>{asset.specification || "—"}</div>
                  </td>
                  <td>
                    <span className="mono">{buyVer ? buyVer.code : `版本 #${asset.purchase_version_id}`}</span>
                    {crossVersion && isSharedStencils && (
                      <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>跨版复用 · 本版购置费 ¥0.00</div>
                    )}
                  </td>
                  <td>{asset.location || "—"}</td>
                  <td className="num">
                    <strong>
                      {asset.on_hand} {asset.unit}
                    </strong>
                  </td>
                  <td className="num">
                    {crossVersion && isSharedStencils
                      ? "¥0.00 (计入购置版)"
                      : formatSpendMap(asset.spend_minor_by_currency)}
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <div style={{ display: "inline-flex", gap: "6px" }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setReceiveTarget(asset);
                          setRecQty(asset.kind === "pcb" ? "5" : "1");
                          setRecPaidMajor(asset.kind === "pcb" ? "50.00" : "30.00");
                          setRecKey(createIdempotencyKey());
                          setRecErr("");
                        }}
                      >
                        <PackagePlus size={13} />
                        收货
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => openUseModal(asset)}
                      >
                        <Wrench size={13} />
                        {asset.kind === "pcb" ? "领用" : "记使用"}
                      </button>
                      {asset.kind === "stencil" && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void openScopeModal(asset)}
                        >
                          <Share2 size={13} />
                          适用版本
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => {
                          setScrapTarget(asset);
                          setScrapQty("1");
                          setScrapReason("");
                          setScrapErr("");
                        }}
                      >
                        <Trash2 size={13} />
                        报废
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      <div className="banner">
        <div>
          <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
            {selectedVersionId
              ? `${versionMap.get(selectedVersionId)?.code ?? "当前版本"} · 资产购置费用小计（与元件领用成本分别核算）`
              : "项目全部版本 · 资产购置费用总计"}
          </div>
          <div className="mono" style={{ fontSize: "18px", fontWeight: 700, color: "var(--accent-primary)" }}>
            {report ? formatSpendMap(report.spend_minor_by_currency) : "—"}
          </div>
        </div>
        <button
          type="button"
          id="btn-create-asset"
          className="btn btn-primary btn-sm"
          disabled={versions.length === 0}
          onClick={openCreateModal}
        >
          <Plus size={14} />
          登记 PCB / 钢网资产
        </button>
      </div>

      {error && <div className="banner banner-danger">{error}</div>}
      {loading && !report ? (
        <div className="empty-state">正在加载项目资产台账…</div>
      ) : (
        report && (
          <>
            <section className="sheet">
              <div className="sheet-header">
                <h3 className="sheet-title">
                  <Layers size={15} />
                  {selectedVersionId ? "本版本购置的 PCB 打样与钢网" : "项目全部购置资产"}
                </h3>
              </div>
              {renderAssetTable(
                report.purchased_assets,
                "该范围尚无购置的 PCB 或钢网资产。",
              )}
            </section>

            {selectedVersionId !== null && (
              <section className="sheet">
                <div className="sheet-header">
                  <h3 className="sheet-title">
                    <Share2 size={15} />
                    本版本可复用的钢网资产 ({report.applicable_stencils.length})
                  </h3>
                  <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                    钢网支持跨版本关联，使用时只增加使用次数而不减少张数；购置费仅计入原购置版本
                  </span>
                </div>
                {renderAssetTable(
                  report.applicable_stencils,
                  "暂无关联到此版本的钢网，可在购置钢网的版本下点击「适用版本」勾选关联。",
                  true,
                )}
              </section>
            )}

            <section className="sheet">
              <div className="sheet-header">
                <h3 className="sheet-title">资产领用、钢网使用与去向明细 ({report.usage.length})</h3>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>资产 SKU</th>
                      <th>操作类型</th>
                      <th>关联版本</th>
                      <th>关联批次</th>
                      <th className="num">数量 / 次数</th>
                      <th>备注</th>
                      <th>操作者</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.usage.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="empty-state">
                          尚无资产使用记录。
                        </td>
                      </tr>
                    ) : (
                      report.usage.map((u) => (
                        <tr key={u.id}>
                          <td className="mono">{formatDateTime(u.created_at)}</td>
                          <td className="mono" style={{ fontWeight: 600 }}>
                            {u.sku}
                          </td>
                          <td>
                            <Badge tone={u.kind === "scrap" ? "danger" : "teal"}>
                              {ASSET_MOVEMENT_LABELS[u.kind] ?? u.kind}
                            </Badge>
                          </td>
                          <td className="mono">{versionMap.get(u.version_id)?.code ?? `#${u.version_id}`}</td>
                          <td>
                            {u.batch_id ? <Link to={`/batches/${u.batch_id}`}>批次 #{u.batch_id}</Link> : "—"}
                          </td>
                          <td className="num">{u.quantity}</td>
                          <td>{u.reason || "—"}</td>
                          <td className="mono">{u.actor}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )
      )}

      {/* Create Asset Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="登记 PCB 打样 / 钢网资产 SKU"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateOpen(false)} disabled={createBusy}>
              取消
            </button>
            <button type="submit" form="create-asset-form" className="btn btn-primary" disabled={createBusy}>
              {createBusy ? "创建中…" : "确认建档"}
            </button>
          </>
        }
      >
        <form id="create-asset-form" onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {createErr && <div className="banner banner-danger">{createErr}</div>}
          <div className="form-grid">
            <label className="field">
              <span className="field-label">购置归属版本 *</span>
              <select
                className="select"
                value={createVersionId}
                onChange={(e) => setCreateVersionId(Number(e.target.value))}
              >
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.code}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">资产类别 *</span>
              <select
                id="asset-kind-select"
                className="select"
                value={kind}
                onChange={(e) => setKind(e.target.value as "pcb" | "stencil")}
              >
                <option value="pcb">PCB 打样 (按片计存)</option>
                <option value="stencil">SMT 钢网 (按张计存，可跨版复用)</option>
              </select>
            </label>
          </div>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">资产 SKU 编码 (项目内唯一) *</span>
              <input
                id="asset-sku-input"
                className="input mono"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                placeholder="例如 PCB-REVA-01 或 STENCIL-01"
                required
              />
            </label>
            <label className="field">
              <span className="field-label">存放位置</span>
              <input
                className="input"
                value={loc}
                onChange={(e) => setLoc(e.target.value)}
                placeholder="例如 钢网架 B2"
              />
            </label>
          </div>
          <label className="field">
            <span className="field-label">资产名称 *</span>
            <input
              id="asset-name-input"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 温控板 Rev A 四层沉金裸板"
              required
            />
          </label>
          <label className="field">
            <span className="field-label">工艺规格</span>
            <input
              className="input"
              value={spec}
              onChange={(e) => setSpec(e.target.value)}
              placeholder="例如 4层, 1.6mm, 沉金 / 0.12mm 激光钢网"
            />
          </label>
        </form>
      </Modal>

      {/* Receive Asset Modal */}
      <Modal
        open={Boolean(receiveTarget)}
        onClose={() => setReceiveTarget(null)}
        title={receiveTarget ? `资产收货 · ${receiveTarget.sku}` : "资产收货"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setReceiveTarget(null)} disabled={recBusy}>
              取消
            </button>
            <button type="submit" form="receive-asset-form" className="btn btn-primary" disabled={recBusy}>
              {recBusy ? "提交中…" : "确认收货入库"}
            </button>
          </>
        }
      >
        {receiveTarget && (
          <form id="receive-asset-form" onSubmit={handleReceive} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {recErr && <div className="banner banner-danger">{recErr}</div>}
            <div className="form-grid">
              <label className="field">
                <span className="field-label">实收数量 ({receiveTarget.unit}) *</span>
                <input
                  id="asset-receive-qty"
                  type="number"
                  min={1}
                  step={1}
                  className="input mono"
                  value={recQty}
                  onChange={(e) => {
                    setRecQty(e.target.value);
                    setRecKey(createIdempotencyKey());
                  }}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">实付总额 (元/主单位，自动换算为分) *</span>
                <input
                  id="asset-receive-amount"
                  className="input mono"
                  value={recPaidMajor}
                  onChange={(e) => {
                    setRecPaidMajor(e.target.value);
                    setRecKey(createIdempotencyKey());
                  }}
                  placeholder="例如 50.00"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">币种</span>
                <input
                  className="input mono"
                  value={recCurrency}
                  onChange={(e) => {
                    setRecCurrency(e.target.value);
                    setRecKey(createIdempotencyKey());
                  }}
                />
              </label>
            </div>
            <div className="form-grid">
              <label className="field">
                <span className="field-label">供应商 *</span>
                <input
                  className="input"
                  value={recSupplier}
                  onChange={(e) => {
                    setRecSupplier(e.target.value);
                    setRecKey(createIdempotencyKey());
                  }}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">订单 / 打样编号</span>
                <input
                  className="input mono"
                  value={recOrderRef}
                  onChange={(e) => {
                    setRecOrderRef(e.target.value);
                    setRecKey(createIdempotencyKey());
                  }}
                  placeholder="例如 JLC-2026-001"
                />
              </label>
              <label className="field">
                <span className="field-label">收货日期</span>
                <input
                  type="date"
                  className="input"
                  value={recDate}
                  onChange={(e) => {
                    setRecDate(e.target.value);
                    setRecKey(createIdempotencyKey());
                  }}
                />
              </label>
            </div>
          </form>
        )}
      </Modal>

      {/* Use Asset Modal */}
      <Modal
        open={Boolean(useTarget)}
        onClose={() => setUseTarget(null)}
        title={useTarget ? `${useTarget.kind === "pcb" ? "PCB 批次领用" : "登记钢网使用"} · ${useTarget.sku}` : "使用资产"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setUseTarget(null)} disabled={useBusy}>
              取消
            </button>
            <button type="submit" form="use-asset-form" className="btn btn-primary" disabled={useBusy}>
              {useBusy ? "提交中…" : "确认登记"}
            </button>
          </>
        }
      >
        {useTarget && (
          <form id="use-asset-form" onSubmit={handleUse} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {useErr && <div className="banner banner-danger">{useErr}</div>}
            <label className="field">
              <span className="field-label">选择进行中的制作批次 *</span>
              <select
                id="asset-use-batch"
                className="select"
                value={useBatchId}
                onChange={(e) => setUseBatchId(e.target.value)}
                required
              >
                <option value="">请选择制作批次…</option>
                {batches
                  .filter((b) =>
                    useTarget.kind === "pcb" ? b.version_id === useTarget.purchase_version_id : true,
                  )
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      #{b.id} {b.name} ({versionMap.get(b.version_id)?.code ?? `v${b.version_id}`} · {b.sets} 套)
                    </option>
                  ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">
                {useTarget.kind === "pcb" ? "领用片数 *" : "本次使用次数 *"}
              </span>
              <input
                id="asset-use-qty"
                type="number"
                min={1}
                step={1}
                className="input mono"
                value={useQty}
                onChange={(e) => setUseQty(e.target.value)}
                required
              />
            </label>
          </form>
        )}
      </Modal>

      {/* Stencil Applicable Versions Modal */}
      <Modal
        open={Boolean(scopeTarget)}
        onClose={() => setScopeTarget(null)}
        title={scopeTarget ? `设置钢网适用版本 · ${scopeTarget.sku}` : "设置适用版本"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setScopeTarget(null)} disabled={scopeBusy}>
              取消
            </button>
            <button type="submit" form="stencil-scope-form" className="btn btn-primary" disabled={scopeBusy}>
              {scopeBusy ? "保存中…" : "保存适用版本"}
            </button>
          </>
        }
      >
        <form id="stencil-scope-form" onSubmit={handleSaveScope} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {scopeErr && <div className="banner banner-danger">{scopeErr}</div>}
          <div style={{ fontSize: "13px", color: "var(--ink-secondary)" }}>
            勾选该钢网可共用的项目版本（费用仍只计入原购置版本一次）：
          </div>
          {versions.map((v) => (
            <label key={v.id} className="check-label">
              <input
                type="checkbox"
                checked={scopeVersionIds.includes(v.id)}
                onChange={(e) => {
                  setScopeVersionIds((prev) =>
                    e.target.checked ? [...prev, v.id] : prev.filter((id) => id !== v.id),
                  );
                }}
              />
              <span className="mono">{v.code}</span>
              <span style={{ color: "var(--ink-muted)", fontSize: "12px" }}>{v.description}</span>
            </label>
          ))}
        </form>
      </Modal>

      {/* Scrap Asset Modal */}
      <Modal
        open={Boolean(scrapTarget)}
        onClose={() => setScrapTarget(null)}
        title={scrapTarget ? `资产报废 · ${scrapTarget.sku}` : "资产报废"}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setScrapTarget(null)} disabled={scrapBusy}>
              取消
            </button>
            <button type="submit" form="scrap-asset-form" className="btn btn-danger" disabled={scrapBusy}>
              {scrapBusy ? "提交中…" : "确认报废"}
            </button>
          </>
        }
      >
        {scrapTarget && (
          <form id="scrap-asset-form" onSubmit={handleScrap} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {scrapErr && <div className="banner banner-danger">{scrapErr}</div>}
            <label className="field">
              <span className="field-label">报废数量 ({scrapTarget.unit}) *</span>
              <input
                type="number"
                min={1}
                step={1}
                className="input mono"
                value={scrapQty}
                onChange={(e) => setScrapQty(e.target.value)}
                required
              />
            </label>
            <label className="field">
              <span className="field-label">报废原因 *</span>
              <input
                className="input"
                value={scrapReason}
                onChange={(e) => setScrapReason(e.target.value)}
                placeholder="例如 钢网张力不足 / 裸板焊盘损坏"
                required
              />
            </label>
          </form>
        )}
      </Modal>

      {/* Asset Details Modal */}
      <Modal
        open={Boolean(detailAsset)}
        onClose={() => setDetailAsset(null)}
        size="lg"
        title={detailAsset ? `资产台账详情 · ${detailAsset.sku}` : "资产详情"}
      >
        {detailAsset && (
          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <div className="banner">
              <div>
                <strong>{detailAsset.name}</strong> · {detailAsset.specification || "无规格说明"}
                <div style={{ fontSize: "12px", color: "var(--ink-secondary)", marginTop: "2px" }}>
                  当前结存 <strong className="mono">{detailAsset.on_hand} {detailAsset.unit}</strong> · 累计支出{" "}
                  <strong className="mono">{formatSpendMap(detailAsset.spend_minor_by_currency)}</strong>
                </div>
              </div>
            </div>

            <div>
              <h4 style={{ margin: "0 0 6px" }}>购置批次 ({detailAsset.receipts.length})</h4>
              <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>批次</th>
                      <th>日期</th>
                      <th>供应商</th>
                      <th>单号</th>
                      <th className="num">实收</th>
                      <th className="num">结余</th>
                      <th className="num">实付金额</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detailAsset.receipts.map((lot) => (
                      <tr key={lot.id}>
                        <td className="mono">#{lot.id}</td>
                        <td className="mono">{lot.received_on}</td>
                        <td>{lot.supplier}</td>
                        <td className="mono">{lot.order_ref || "—"}</td>
                        <td className="num">{lot.quantity}</td>
                        <td className="num">{lot.remaining}</td>
                        <td className="num">{formatMinor(lot.paid_minor, lot.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <h4 style={{ margin: "0 0 6px" }}>流转记录 ({detailAsset.movements.length})</h4>
              <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型</th>
                      <th className="num">数量/次数</th>
                      <th>关联批次</th>
                      <th>原因</th>
                      <th>操作者</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detailAsset.movements.map((m) => (
                      <tr key={m.id}>
                        <td className="mono">{formatDateTime(m.created_at)}</td>
                        <td>{ASSET_MOVEMENT_LABELS[m.kind] ?? m.kind}</td>
                        <td className="num">{m.quantity}</td>
                        <td>{m.batch_id ? <Link to={`/batches/${m.batch_id}`}>批次 #{m.batch_id}</Link> : "—"}</td>
                        <td>{m.reason || "—"}</td>
                        <td className="mono">{m.actor}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
