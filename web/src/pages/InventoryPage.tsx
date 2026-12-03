import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { PackagePlus, Plus, QrCode, Search, SlidersHorizontal } from "lucide-react";
import { api, formatError } from "../api/client";
import type { InventorySummary, PartView } from "../api/types";
import { formatMoney } from "../utils/format";
import { Badge } from "../components/Badge";
import { CameraScanner } from "../components/CameraScanner";
import { Modal } from "../components/Modal";
import { PartFormModal } from "../components/parts/PartFormModal";
import { ReceivePartModal } from "../components/parts/ReceivePartModal";
import { StockCountModal } from "../components/parts/StockCountModal";
import { useToast } from "../components/ToastContext";

export function InventoryPage() {
  const navigate = useNavigate();
  const { pushToast } = useToast();
  const [summary, setSummary] = useState<InventorySummary | null>(null);
  const [parts, setParts] = useState<PartView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [onlyUnavailable, setOnlyUnavailable] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [prefillSku, setPrefillSku] = useState("");
  const [receiveTarget, setReceiveTarget] = useState<PartView | null>(null);
  const [countTarget, setCountTarget] = useState<PartView | null>(null);

  // Quick scan lookup modal
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [scanText, setScanText] = useState("");
  const [scanBusy, setScanBusy] = useState(false);
  const [scanCandidates, setScanCandidates] = useState<string[]>([]);
  const [scanNote, setScanNote] = useState("");

  const load = useCallback(async (q: string, unavailable: boolean) => {
    setLoading(true);
    setError("");
    try {
      const [sum, list] = await Promise.all([
        api.inventorySummary(),
        api.listParts({ q, unavailable }),
      ]);
      setSummary(sum);
      setParts(list);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load(query, onlyUnavailable);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [query, onlyUnavailable, load]);

  const performScanLookup = async (label: string, selectedSku?: string) => {
    if (!label.trim()) return;
    setScanBusy(true);
    setScanNote("");
    setScanCandidates([]);
    try {
      const res = await api.resolveScan({ label: label.trim(), selected_sku: selectedSku ?? null });
      if (res.part) {
        setScanModalOpen(false);
        navigate(`/parts/${res.part.id}`);
        return;
      }
      if (res.status === "new_sku" && res.sku) {
        setScanModalOpen(false);
        setPrefillSku(res.sku);
        setCreateOpen(true);
        pushToast(`库存暂无 ${res.sku}，可先新建元件档案`, "info");
        return;
      }
      setScanCandidates(res.candidates);
      setScanNote(
        res.candidates.length > 0
          ? "检测到多个候选 C 编号，请选择要定位的料号："
          : "未能在标签中识别出明确的 C 编号，请核对或手动输入。",
      );
    } catch (err) {
      setScanNote(formatError(err));
    } finally {
      setScanBusy(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">库存总览</h1>
          <p className="page-subtitle">
            立创商品编号（C 编号）台账、实时可用量、移动加权平均成本与购买追溯
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            id="btn-scan-locate"
            className="btn"
            onClick={() => {
              setScanText("");
              setScanNote("");
              setScanCandidates([]);
              setScanModalOpen(true);
            }}
          >
            <QrCode size={15} />
            扫码定位元件
          </button>
          <button
            type="button"
            id="btn-new-part"
            className="btn btn-primary"
            onClick={() => {
              setPrefillSku("");
              setCreateOpen(true);
            }}
          >
            <Plus size={15} />
            新建元件 SKU
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <section className="ledger-strip" aria-label="库存总计">
        <div className="ledger-cell">
          <div className="ledger-label">在册 SKU 数</div>
          <div className="ledger-value">{summary ? summary.sku_count : "—"}</div>
          <div className="ledger-sub">
            无可用库存 {summary ? summary.unavailable_sku_count : "—"} 种
          </div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">实物实存总量</div>
          <div className="ledger-value">{summary ? summary.quantity.toLocaleString("zh-CN") : "—"}</div>
          <div className="ledger-sub">全库盘存颗数</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">批次已预留</div>
          <div className="ledger-value warn">{summary ? summary.reserved.toLocaleString("zh-CN") : "—"}</div>
          <div className="ledger-sub">尚未领走的有效占用</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">全局可用总量</div>
          <div className="ledger-value accent">{summary ? summary.available.toLocaleString("zh-CN") : "—"}</div>
          <div className="ledger-sub">实存 − 有效预留</div>
        </div>
        <div className="ledger-cell">
          <div className="ledger-label">库存账面总金额</div>
          <div className="ledger-value">{summary ? formatMoney(summary.amount) : "—"}</div>
          <div className="ledger-sub">移动加权平均成本总计</div>
        </div>
      </section>

      {error && <div className="banner banner-danger">{error}</div>}

      <section className="sheet">
        <div className="toolbar">
          <div className="toolbar-group" style={{ flex: "1 1 320px" }}>
            <div className="input-with-icon" style={{ flex: "1 1 260px", maxWidth: "420px" }}>
              <Search size={15} />
              <input
                id="inventory-search"
                className="input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="按 C 编号、型号、名称、封装或库位搜索…"
              />
            </div>
            <label className="check-label">
              <input
                id="filter-unavailable"
                type="checkbox"
                checked={onlyUnavailable}
                onChange={(e) => setOnlyUnavailable(e.target.checked)}
              />
              <span>仅看无可用量</span>
            </label>
          </div>
          <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>
            共显示 <strong className="mono">{parts.length}</strong> 个 SKU
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>C 编号</th>
                <th>名称 / 规格型号</th>
                <th>封装</th>
                <th>库位</th>
                <th className="num">实存</th>
                <th className="num">预留</th>
                <th className="num">可用量</th>
                <th className="num">最新进价</th>
                <th className="num">平均成本</th>
                <th className="num">账面金额</th>
                <th style={{ textAlign: "right" }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && parts.length === 0 ? (
                <tr>
                  <td colSpan={11} className="empty-state">
                    正在加载库存数据…
                  </td>
                </tr>
              ) : parts.length === 0 ? (
                <tr>
                  <td colSpan={11} className="empty-state">
                    {query || onlyUnavailable
                      ? "没有符合当前筛选条件的元件。"
                      : "库存尚无元件记录，请点击「新建元件 SKU」或前往「收货与盘点」导入订单。"}
                  </td>
                </tr>
              ) : (
                parts.map((part) => (
                  <tr key={part.id}>
                    <td>
                      <Link to={`/parts/${part.id}`} className="sku-chip" style={{ textDecoration: "none" }}>
                        {part.sku}
                      </Link>
                    </td>
                    <td>
                      <Link to={`/parts/${part.id}`} style={{ fontWeight: 600, color: "var(--ink-primary)" }}>
                        {part.name || "（未命名元件）"}
                      </Link>
                      {part.model && (
                        <div className="mono" style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                          {part.model}
                        </div>
                      )}
                    </td>
                    <td className="mono">{part.package || "—"}</td>
                    <td>{part.location || "—"}</td>
                    <td className="num">{part.quantity}</td>
                    <td className="num" style={{ color: part.reserved > 0 ? "var(--status-warning)" : "var(--ink-muted)" }}>
                      {part.reserved}
                    </td>
                    <td className="num">
                      {part.available > 0 ? (
                        <Badge tone="success">{part.available}</Badge>
                      ) : (
                        <Badge tone="danger">0</Badge>
                      )}
                    </td>
                    <td className="num">{formatMoney(part.latest_price)}</td>
                    <td className="num">{formatMoney(part.average_cost)}</td>
                    <td className="num" style={{ fontWeight: 600 }}>
                      {formatMoney(part.amount)}
                    </td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <div style={{ display: "inline-flex", gap: "6px" }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setReceiveTarget(part)}
                          title="手工入库或期初登记"
                        >
                          <PackagePlus size={13} />
                          入库
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setCountTarget(part)}
                          title="盘点库存"
                        >
                          <SlidersHorizontal size={13} />
                          盘点
                        </button>
                        <Link to={`/parts/${part.id}`} className="btn btn-sm">
                          详情
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Modals */}
      <PartFormModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        initialSku={prefillSku}
        onSaved={() => void load(query, onlyUnavailable)}
      />

      <ReceivePartModal
        open={Boolean(receiveTarget)}
        onClose={() => setReceiveTarget(null)}
        part={receiveTarget}
        onReceived={() => void load(query, onlyUnavailable)}
      />

      <StockCountModal
        open={Boolean(countTarget)}
        onClose={() => setCountTarget(null)}
        part={countTarget}
        onCounted={() => void load(query, onlyUnavailable)}
      />

      <Modal
        open={scanModalOpen}
        onClose={() => setScanModalOpen(false)}
        title="扫码定位元件"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void performScanLookup(scanText);
          }}
          style={{ display: "flex", gap: "8px" }}
        >
          <input
            id="quick-scan-input"
            className="input mono"
            autoFocus
            value={scanText}
            onChange={(e) => setScanText(e.target.value)}
            placeholder="扫入立创料袋条码/二维码或输入 C 编号…"
          />
          <button type="submit" className="btn btn-primary" disabled={scanBusy}>
            {scanBusy ? "识别中…" : "定位"}
          </button>
        </form>

        <CameraScanner
          compact
          onDecoded={(decoded) => {
            setScanText(decoded);
            void performScanLookup(decoded);
          }}
        />

        {scanNote && <div className="banner banner-warning">{scanNote}</div>}

        {scanCandidates.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
            {scanCandidates.map((code) => (
              <button
                key={code}
                type="button"
                className="btn btn-sm"
                onClick={() => void performScanLookup(scanText, code)}
              >
                选择 {code}
              </button>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}
