import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, PackageCheck, Plus, QrCode, Search, Trash2, AlertTriangle } from "lucide-react";
import { api, createIdempotencyKey, formatError } from "../../api/client";
import type { OrderSummary, PartView, ScanOut, ScannedLineOut } from "../../api/types";
import { formatMoney, isValidSku, normalizeSkuInput } from "../../utils/format";
import { Badge } from "../Badge";
import { CameraScanner } from "../CameraScanner";
import { useToast } from "../ToastContext";

interface BagCandidate {
  bagId: string;
  scannedAt: string;
  rawLabel: string;
  scan: ScanOut;
  // User selections
  selectedLineId: number | null;
  mode: "order" | "manual" | "opening";
  quantity: string;
  unitPrice: string;
  amount: string;
  priceMode: "unit_price" | "amount";
  confirmZeroPrice: boolean;
  splitOverDelivery: boolean;
  overDeliveryUnitPrice: string;
  supplier: string;
  source: string;
  // For brand-new SKU creation
  newName: string;
  newModel: string;
  newPackage: string;
  newLocation: string;
  // Manual search binding
  manualSkuInput: string;
  // Submission state
  idemKey: string;
  status: "pending" | "confirmed" | "error";
  resultMessage: string;
}

function extractQtyHint(label: string): string {
  const match = label.match(/(?:qty|quantity|数量|PCS)["\s:=：]+([0-9]{1,7})/i);
  return match ? match[1] : "";
}

function isZeroPriceLine(line: ScannedLineOut, enteredUnitPrice: string): boolean {
  if (enteredUnitPrice.trim() !== "") {
    return /^0(?:\.0+)?$/.test(enteredUnitPrice.trim());
  }
  if (line.line_total !== null) {
    return /^0(?:\.0+)?$/.test(line.line_total);
  }
  if (line.unit_price !== null) {
    return /^0(?:\.0+)?$/.test(line.unit_price);
  }
  return false;
}

function buildBagFromScan(rawLabel: string, scan: ScanOut): BagCandidate {
  const firstLine = scan.order_lines.length === 1 ? scan.order_lines[0] : null;
  const hasLines = scan.order_lines.length > 0;
  return {
    bagId: createIdempotencyKey(),
    scannedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    rawLabel,
    scan,
    selectedLineId: firstLine ? firstLine.id : null,
    mode: hasLines ? "order" : "manual",
    quantity: extractQtyHint(rawLabel),
    unitPrice: "",
    amount: "",
    priceMode: "unit_price",
    confirmZeroPrice: false,
    splitOverDelivery: false,
    overDeliveryUnitPrice: firstLine?.unit_price ?? "",
    supplier: "立创商城",
    source: "",
    newName: firstLine?.name ?? "",
    newModel: firstLine?.model ?? "",
    newPackage: firstLine?.package ?? "",
    newLocation: "",
    manualSkuInput: "",
    idemKey: createIdempotencyKey(),
    status: "pending",
    resultMessage: "",
  };
}

export function ScanWorkbench() {
  const { pushToast } = useToast();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [labelInput, setLabelInput] = useState("");
  const [orderFilterId, setOrderFilterId] = useState<string>("");
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [autoFocusScanner, setAutoFocusScanner] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [bags, setBags] = useState<BagCandidate[]>([]);
  const [allParts, setAllParts] = useState<PartView[]>([]);
  const [receivedOn, setReceivedOn] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);

  useEffect(() => {
    void api.listOrders({ limit: 100 }).then(setOrders).catch(() => undefined);
    void api.listParts().then(setAllParts).catch(() => undefined);
  }, []);

  const refreshPartsCache = async () => {
    try {
      setAllParts(await api.listParts());
    } catch {
      // ignore
    }
  };

  const addScanCandidate = async (raw: string) => {
    const label = raw.trim();
    if (!label) return;
    setScanning(true);
    try {
      const scan = await api.resolveScan({
        label,
        order_id: orderFilterId ? Number(orderFilterId) : null,
      });
      setBags((prev) => [buildBagFromScan(label, scan), ...prev]);
      setLabelInput("");
      if (autoFocusScanner) {
        inputRef.current?.focus();
      }
    } catch (err) {
      pushToast(formatError(err), "error");
    } finally {
      setScanning(false);
    }
  };

  const updateBag = (bagId: string, patch: Partial<BagCandidate>, resetKey = true) => {
    setBags((prev) =>
      prev.map((bag) => {
        if (bag.bagId !== bagId) return bag;
        return {
          ...bag,
          status: bag.status === "confirmed" ? "confirmed" : "pending",
          resultMessage: bag.status === "confirmed" ? bag.resultMessage : "",
          ...patch,
          idemKey: resetKey ? createIdempotencyKey() : bag.idemKey,
        };
      }),
    );
  };

  const rebindBagSku = async (bagId: string, rawLabel: string, selectedSku: string) => {
    if (!isValidSku(selectedSku)) {
      pushToast("请输入有效的 C 编号，例如 C25804", "error");
      return;
    }
    try {
      const scan = await api.resolveScan({
        label: rawLabel,
        selected_sku: normalizeSkuInput(selectedSku),
        order_id: orderFilterId ? Number(orderFilterId) : null,
      });
      setBags((prev) =>
        prev.map((bag) => {
          if (bag.bagId !== bagId) return bag;
          const fresh = buildBagFromScan(rawLabel, scan);
          return { ...fresh, bagId: bag.bagId, scannedAt: bag.scannedAt };
        }),
      );
    } catch (err) {
      pushToast(formatError(err), "error");
    }
  };

  const removeBag = (bagId: string) => {
    setBags((prev) => prev.filter((b) => b.bagId !== bagId));
  };

  const ensurePartExists = async (bag: BagCandidate): Promise<PartView> => {
    if (bag.scan.part) {
      return api.getPart(bag.scan.part.id);
    }
    const sku = bag.scan.sku!;
    try {
      return await api.createPart({
        sku,
        name: bag.newName.trim(),
        model: bag.newModel.trim(),
        package: bag.newPackage.trim(),
        location: bag.newLocation.trim(),
      });
    } catch {
      const existing = await api.listParts({ q: sku });
      const exact = existing.find((p) => p.sku === sku);
      if (exact) return exact;
      throw new Error(`无法创建或找到元件 ${sku}`);
    }
  };

  const confirmSingleBag = async (bag: BagCandidate) => {
    const qty = Number(bag.quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      updateBag(bag.bagId, { status: "error", resultMessage: "请填写有效的正整数实收数量。" }, false);
      return;
    }

    if (bag.mode === "order") {
      const line = bag.scan.order_lines.find((l) => l.id === bag.selectedLineId);
      if (!line) {
        updateBag(bag.bagId, { status: "error", resultMessage: "请先选择对应的采购订单行。" }, false);
        return;
      }
      if (line.needs_price && !bag.unitPrice.trim()) {
        updateBag(bag.bagId, { status: "error", resultMessage: "该订单行缺少单价，请先补填成交单价。" }, false);
        return;
      }
      const zero = isZeroPriceLine(line, bag.unitPrice);
      if (zero && !bag.confirmZeroPrice) {
        updateBag(bag.bagId, { status: "error", resultMessage: "零元收货须明确勾选确认。" }, false);
        return;
      }

      const overQty = qty - line.outstanding;
      if (overQty > 0 && !bag.splitOverDelivery) {
        updateBag(
          bag.bagId,
          {
            status: "error",
            resultMessage: `核对数量 (${qty}) 超出订单行待收量 (${line.outstanding})，请勾选下方拆分登记差异或调整数量。`,
          },
          false,
        );
        return;
      }
      const orderReceiveQty = overQty > 0 ? line.outstanding : qty;
      const extraUnitPrice =
        bag.overDeliveryUnitPrice.trim() ||
        bag.unitPrice.trim() ||
        line.unit_price ||
        "";
      if (overQty > 0 && !extraUnitPrice) {
        updateBag(
          bag.bagId,
          { status: "error", resultMessage: "超收部分单独登记手工收货差异时须提供单价（免费请填 0）。" },
          false,
        );
        return;
      }

      try {
        let msg = "";
        if (orderReceiveQty > 0) {
          const conf = await api.receiveOrder(
            line.order_id,
            {
              items: [
                {
                  line_id: line.id,
                  quantity: orderReceiveQty,
                  unit_price: line.needs_price ? bag.unitPrice.trim() : null,
                  confirm_zero_price: zero,
                },
              ],
              received_on: receivedOn || null,
            },
            bag.idemKey,
          );
          msg = `订单 ${line.order_number} 已收 ${orderReceiveQty} 颗（¥${conf.receipts[0]?.amount ?? "—"}）`;
        }
        if (overQty > 0) {
          const part = await ensurePartExists(bag);
          await api.receivePart(part.id, {
            kind: "receipt",
            quantity: overQty,
            unit_price: extraUnitPrice,
            supplier: bag.supplier.trim() || "立创商城",
            source: `超收差异 (${line.order_number}/${line.source_line || line.sku})`,
            received_on: receivedOn || null,
          });
          msg += `${msg ? "；" : ""}另登记超收差异 +${overQty} 颗`;
        }
        updateBag(bag.bagId, { status: "confirmed", resultMessage: msg }, false);
        pushToast(`${bag.scan.sku} ${msg}`, "success");
        await refreshPartsCache();
        if (bag.scan.sku) {
          try {
            const refreshed = await api.resolveScan({
              label: bag.scan.sku,
              selected_sku: bag.scan.sku,
              order_id: orderFilterId ? Number(orderFilterId) : null,
            });
            setBags((prev) =>
              prev.map((other) => {
                if (other.bagId === bag.bagId || other.status === "confirmed" || other.scan.sku !== bag.scan.sku) {
                  return other;
                }
                const stillValid = refreshed.order_lines.some((l) => l.id === other.selectedLineId);
                return {
                  ...other,
                  scan: refreshed,
                  selectedLineId: stillValid
                    ? other.selectedLineId
                    : refreshed.order_lines.length === 1
                      ? refreshed.order_lines[0].id
                      : null,
                };
              }),
            );
          } catch {
            // ignore background refresh error
          }
        }
      } catch (err) {
        updateBag(bag.bagId, { status: "error", resultMessage: formatError(err) }, false);
      }
      return;
    }

    // Manual receipt or opening stock
    if (!bag.scan.sku) {
      updateBag(bag.bagId, { status: "error", resultMessage: "请先绑定有效的 C 编号。" }, false);
      return;
    }
    const priceVal =
      bag.mode === "opening" || bag.priceMode === "unit_price" ? bag.unitPrice.trim() : bag.amount.trim();
    if (!priceVal) {
      updateBag(bag.bagId, { status: "error", resultMessage: "请填写单价或实付金额（免费填 0）。" }, false);
      return;
    }

    try {
      const part = await ensurePartExists(bag);
      const res = await api.receivePart(
        part.id,
        {
          kind: bag.mode === "opening" ? "opening" : "receipt",
          quantity: qty,
          unit_price: bag.mode === "opening" || bag.priceMode === "unit_price" ? priceVal : null,
          amount: bag.mode === "manual" && bag.priceMode === "amount" ? priceVal : null,
          supplier: bag.supplier.trim() || (bag.mode === "opening" ? "期初盘点" : "立创商城"),
          source: bag.source.trim() || (bag.mode === "opening" ? "扫码期初建档" : "扫码手工入库"),
          received_on: receivedOn || null,
        },
        bag.idemKey,
      );
      const msg = `${bag.mode === "opening" ? "期初建档" : "手工收货"} +${qty} 颗，结存 ${res.part.quantity} 颗`;
      updateBag(bag.bagId, { status: "confirmed", resultMessage: msg }, false);
      pushToast(`${bag.scan.sku} ${msg}`, "success");
      await refreshPartsCache();
    } catch (err) {
      updateBag(bag.bagId, { status: "error", resultMessage: formatError(err) }, false);
    }
  };

  const pendingBags = useMemo(() => bags.filter((b) => b.status !== "confirmed"), [bags]);

  // Compute cumulative queued quantity per order line so user sees multi-bag over-delivery warnings live
  const queuedQtyByLineId = useMemo(() => {
    const map = new Map<number, number>();
    for (const bag of pendingBags) {
      if (bag.mode === "order" && bag.selectedLineId) {
        const q = Number(bag.quantity);
        if (Number.isInteger(q) && q > 0) {
          map.set(bag.selectedLineId, (map.get(bag.selectedLineId) ?? 0) + q);
        }
      }
    }
    return map;
  }, [pendingBags]);

  const confirmAllReady = async () => {
    if (pendingBags.length === 0) return;
    setBulkBusy(true);
    // Process in reverse (oldest scanned first) so earlier bags claim order balance cleanly
    const ordered = [...pendingBags].reverse();
    for (const bag of ordered) {
      if (bag.scan.status === "needs_review" || !bag.quantity.trim()) continue;
      await confirmSingleBag(bag);
    }
    setBulkBusy(false);
  };

  return (
    <div className="scan-grid">
      {/* Left: Scanner Input & Controls */}
      <div className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">
            <QrCode size={16} />
            扫码识别与料袋采集
          </h2>
        </div>
        <div className="sheet-body" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <label className="field">
            <span className="field-label">限定匹配订单（可选）</span>
            <select
              id="scan-order-filter"
              className="select"
              value={orderFilterId}
              onChange={(e) => setOrderFilterId(e.target.value)}
            >
              <option value="">全部未收齐订单</option>
              {orders.map((ord) => (
                <option key={ord.id} value={ord.id}>
                  {ord.number} · {ord.supplier}
                </option>
              ))}
            </select>
          </label>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void addScanCandidate(labelInput);
            }}
            style={{ display: "flex", flexDirection: "column", gap: "8px" }}
          >
            <label className="field">
              <span className="field-label">扫码枪输入 / 标签内容 / C 编号</span>
              <input
                ref={inputRef}
                id="scan-label-input"
                className="input mono"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                placeholder="扫入立创料袋条码，或输入 C25804 后回车…"
                autoFocus
              />
            </label>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
              <label className="check-label" style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
                <input
                  type="checkbox"
                  checked={autoFocusScanner}
                  onChange={(e) => setAutoFocusScanner(e.target.checked)}
                />
                <span>扫码后保持焦点</span>
              </label>
              <button
                type="submit"
                id="btn-scan-add"
                className="btn btn-primary btn-sm"
                disabled={scanning || !labelInput.trim()}
              >
                <Plus size={14} />
                {scanning ? "识别中…" : "加入候选队列"}
              </button>
            </div>
          </form>

          <div className="divider" />

          <CameraScanner
            onDecoded={(text) => {
              void addScanCandidate(text);
            }}
          />

          <div className="divider" />

          <label className="field">
            <span className="field-label">统一入库日期（可选，默认今日）</span>
            <input
              type="date"
              className="input input-sm"
              value={receivedOn}
              onChange={(e) => setReceivedOn(e.target.value)}
            />
          </label>

          <div style={{ fontSize: "12px", color: "var(--ink-muted)", lineHeight: 1.55 }}>
            <div>• 连续扫码会为每袋元件生成独立候选卡片，同一 C 编号可分别核对多袋数量。</div>
            <div>• 仅在您核对数量、单价及匹配订单行并点击确认后才记入库存账本。</div>
          </div>
        </div>
      </div>

      {/* Right: Candidate Bag Queue */}
      <div className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">
            <PackageCheck size={16} />
            待核对料袋队列 ({pendingBags.length} 袋待确认 / 共 {bags.length} 袋)
          </h2>
          <div style={{ display: "flex", gap: "8px" }}>
            {bags.some((b) => b.status === "confirmed") && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setBags((prev) => prev.filter((b) => b.status !== "confirmed"))}
              >
                清除已确认
              </button>
            )}
            <button
              type="button"
              id="btn-confirm-all-bags"
              className="btn btn-primary btn-sm"
              disabled={bulkBusy || pendingBags.length === 0}
              onClick={() => void confirmAllReady()}
            >
              {bulkBusy ? "批量记账中…" : "批量确认已填数量料袋"}
            </button>
          </div>
        </div>

        <div className="sheet-body" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {bags.length === 0 ? (
            <div className="empty-state">
              请使用左侧扫码枪、摄像头或手工输入 C 编号开始扫描料袋。
            </div>
          ) : (
            bags.map((bag, idx) => {
              const selectedLine = bag.scan.order_lines.find((l) => l.id === bag.selectedLineId) ?? null;
              const enteredQty = Number(bag.quantity);
              const totalQueuedForLine = selectedLine ? queuedQtyByLineId.get(selectedLine.id) ?? 0 : 0;
              const isOverLine =
                bag.mode === "order" &&
                selectedLine !== null &&
                Number.isInteger(enteredQty) &&
                enteredQty > selectedLine.outstanding;
              const isCumulativeOver =
                bag.mode === "order" &&
                selectedLine !== null &&
                !isOverLine &&
                totalQueuedForLine > selectedLine.outstanding;
              const zeroRequired =
                bag.mode === "order" && selectedLine !== null && isZeroPriceLine(selectedLine, bag.unitPrice);

              return (
                <div
                  key={bag.bagId}
                  className={`bag-card ${
                    bag.status === "confirmed"
                      ? "bag-confirmed"
                      : bag.scan.status === "needs_review" || isOverLine || isCumulativeOver
                        ? "bag-warn"
                        : ""
                  }`}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <Badge tone="neutral">料袋 #{bags.length - idx}</Badge>
                      {bag.scan.sku ? (
                        <span className="sku-chip">{bag.scan.sku}</span>
                      ) : (
                        <Badge tone="warning">待识别绑码</Badge>
                      )}
                      {bag.scan.part && (
                        <>
                          <strong>{bag.scan.part.name || "未命名元件"}</strong>
                          {bag.scan.part.model && <span className="mono">{bag.scan.part.model}</span>}
                          {bag.scan.part.package && <Badge>{bag.scan.part.package}</Badge>}
                          <span style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
                            现存 <strong className="mono">{bag.scan.part.quantity}</strong> 颗
                          </span>
                        </>
                      )}
                      {bag.scan.status === "new_sku" && <Badge tone="info">库存新 SKU</Badge>}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span className="mono" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                        {bag.scannedAt}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => removeBag(bag.bagId)}
                        title="移除此候选记录"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)", wordBreak: "break-all" }}>
                    原始标签：<span className="mono">{bag.rawLabel}</span>
                  </div>

                  {bag.status === "confirmed" ? (
                    <div className="banner banner-success">
                      <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <CheckCircle2 size={16} />
                        {bag.resultMessage}
                      </span>
                      {bag.scan.part && (
                        <Link to={`/parts/${bag.scan.part.id}`} className="btn btn-sm">
                          查看台账
                        </Link>
                      )}
                    </div>
                  ) : bag.scan.status === "needs_review" ? (
                    /* Ambiguous or Unrecognized Tag -> Manual Search & Binding */
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      <div className="banner banner-warning">
                        <span>
                          {bag.scan.candidates.length > 0
                            ? "标签中识别到多个候选 C 编号，请选择或手动搜索绑定："
                            : "未能自动识别出明确 C 编号，请搜索库存或手动输入 C 编号绑定此料袋："}
                        </span>
                      </div>

                      {bag.scan.candidates.length > 0 && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                          {bag.scan.candidates.map((code) => (
                            <button
                              key={code}
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void rebindBagSku(bag.bagId, bag.rawLabel, code)}
                            >
                              绑定 {code}
                            </button>
                          ))}
                        </div>
                      )}

                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                        <input
                          className="input input-sm mono"
                          style={{ flex: "1 1 160px" }}
                          value={bag.manualSkuInput}
                          onChange={(e) => updateBag(bag.bagId, { manualSkuInput: e.target.value }, false)}
                          placeholder="输入 C 编号 (如 C25804) 或关键词…"
                        />
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void rebindBagSku(bag.bagId, bag.rawLabel, bag.manualSkuInput)}
                        >
                          绑定编号
                        </button>
                      </div>

                      {bag.manualSkuInput.trim().length >= 2 && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                          {allParts
                            .filter((p) => {
                              const kw = bag.manualSkuInput.trim().toLowerCase();
                              return (
                                p.sku.toLowerCase().includes(kw) ||
                                p.name.toLowerCase().includes(kw) ||
                                p.model.toLowerCase().includes(kw)
                              );
                            })
                            .slice(0, 6)
                            .map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void rebindBagSku(bag.bagId, bag.rawLabel, p.sku)}
                              >
                                <Search size={12} />
                                {p.sku} · {p.name || p.model}
                              </button>
                            ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    /* Resolved SKU -> Order Line Selection OR Manual / Opening Stock */
                    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                      {bag.resultMessage && bag.status === "error" && (
                        <div className="banner banner-danger">{bag.resultMessage}</div>
                      )}

                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
                        {bag.scan.order_lines.length > 0 && (
                          <button
                            type="button"
                            className={`btn btn-sm ${bag.mode === "order" ? "btn-primary" : ""}`}
                            onClick={() => updateBag(bag.bagId, { mode: "order" })}
                          >
                            按待收订单行核销 ({bag.scan.order_lines.length})
                          </button>
                        )}
                        <button
                          type="button"
                          className={`btn btn-sm ${bag.mode === "manual" ? "btn-primary" : ""}`}
                          onClick={() => updateBag(bag.bagId, { mode: "manual" })}
                        >
                          无订单手工收货
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm ${bag.mode === "opening" ? "btn-primary" : ""}`}
                          onClick={() => updateBag(bag.bagId, { mode: "opening" })}
                        >
                          旧库存期初建档
                        </button>
                      </div>

                      {bag.mode === "order" && bag.scan.order_lines.length > 0 && (
                        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                          <div className="field-label">
                            核对并选定匹配的订单行{bag.scan.order_lines.length > 1 ? "（同料号多行，请仔细比对型号与行号）" : ""}：
                          </div>
                          {bag.scan.order_lines.map((line) => (
                            <label
                              key={line.id}
                              style={{
                                display: "flex",
                                alignItems: "flex-start",
                                gap: "8px",
                                padding: "8px 10px",
                                borderRadius: "var(--radius-sm)",
                                border: `1px solid ${bag.selectedLineId === line.id ? "var(--accent-primary)" : "var(--border-subtle)"}`,
                                background: bag.selectedLineId === line.id ? "var(--accent-primary-soft)" : "var(--bg-hover)",
                                cursor: "pointer",
                                fontSize: "12.5px",
                              }}
                            >
                              <input
                                type="radio"
                                name={`line-${bag.bagId}`}
                                checked={bag.selectedLineId === line.id}
                                onChange={() =>
                                  updateBag(bag.bagId, {
                                    selectedLineId: line.id,
                                    overDeliveryUnitPrice: line.unit_price ?? "",
                                  })
                                }
                              />
                              <div style={{ flex: 1 }}>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                                  <strong className="mono">{line.order_number}</strong>
                                  {line.source_line && <Badge>行 {line.source_line}</Badge>}
                                  <span>{line.name || "—"}</span>
                                  {line.model && <span className="mono">{line.model}</span>}
                                  {line.package && <span className="mono">({line.package})</span>}
                                </div>
                                <div style={{ color: "var(--ink-secondary)", marginTop: "2px" }}>
                                  订购 <strong className="mono">{line.ordered}</strong> · 已收{" "}
                                  <strong className="mono">{line.received}</strong> · 待收{" "}
                                  <strong className="mono" style={{ color: "var(--accent-primary)" }}>
                                    {line.outstanding}
                                  </strong>{" "}
                                  ·{" "}
                                  {line.needs_price ? (
                                    <Badge tone="warning">待补价</Badge>
                                  ) : line.line_total !== null ? (
                                    <span>行实付 {formatMoney(line.line_total)}</span>
                                  ) : (
                                    <span>单价 {formatMoney(line.unit_price)}</span>
                                  )}
                                </div>
                              </div>
                            </label>
                          ))}
                        </div>
                      )}

                      {bag.mode !== "order" && !bag.scan.part && (
                        <div className="form-grid" style={{ background: "var(--bg-recessed)", padding: "10px", borderRadius: "var(--radius-sm)" }}>
                          <label className="field">
                            <span className="field-label">元件名称</span>
                            <input
                              className="input input-sm"
                              value={bag.newName}
                              onChange={(e) => updateBag(bag.bagId, { newName: e.target.value }, false)}
                              placeholder="名称"
                            />
                          </label>
                          <label className="field">
                            <span className="field-label">型号</span>
                            <input
                              className="input input-sm mono"
                              value={bag.newModel}
                              onChange={(e) => updateBag(bag.bagId, { newModel: e.target.value }, false)}
                              placeholder="型号"
                            />
                          </label>
                          <label className="field">
                            <span className="field-label">封装</span>
                            <input
                              className="input input-sm mono"
                              value={bag.newPackage}
                              onChange={(e) => updateBag(bag.bagId, { newPackage: e.target.value }, false)}
                              placeholder="如 0402"
                            />
                          </label>
                          <label className="field">
                            <span className="field-label">库位</span>
                            <input
                              className="input input-sm"
                              value={bag.newLocation}
                              onChange={(e) => updateBag(bag.bagId, { newLocation: e.target.value }, false)}
                              placeholder="如 A-01"
                            />
                          </label>
                        </div>
                      )}

                      <div className="form-grid">
                        <div className="field">
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                            <label htmlFor={`bag-qty-${bag.bagId}`} className="field-label">
                              本袋实收数量 (颗) *
                            </label>
                            {bag.mode === "order" && selectedLine && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                style={{ padding: "0 4px", fontSize: "11px" }}
                                onClick={() =>
                                  updateBag(bag.bagId, { quantity: String(selectedLine.outstanding) })
                                }
                              >
                                填入待收 {selectedLine.outstanding}
                              </button>
                            )}
                          </div>
                          <input
                            id={`bag-qty-${bag.bagId}`}
                            type="number"
                            min={1}
                            step={1}
                            className="input input-sm mono"
                            value={bag.quantity}
                            onChange={(e) => updateBag(bag.bagId, { quantity: e.target.value })}
                            placeholder="核对整袋数量"
                          />
                        </div>

                        {bag.mode === "order" && selectedLine?.needs_price && (
                          <label className="field">
                            <span className="field-label">补录成交单价 (元) *</span>
                            <input
                              className="input input-sm mono"
                              value={bag.unitPrice}
                              onChange={(e) => updateBag(bag.bagId, { unitPrice: e.target.value })}
                              placeholder="例如 0.25，免费填 0"
                            />
                          </label>
                        )}

                        {bag.mode !== "order" && (
                          <>
                            <label className="field">
                              <span className="field-label">
                                {bag.mode === "opening"
                                  ? "期初单价 (元) *"
                                  : bag.priceMode === "unit_price"
                                    ? "成交单价 (元) *"
                                    : "实付金额 (元) *"}
                              </span>
                              <div style={{ display: "flex", gap: "4px" }}>
                                {bag.mode === "manual" && (
                                  <select
                                    className="select input-sm"
                                    style={{ width: "92px" }}
                                    value={bag.priceMode}
                                    onChange={(e) =>
                                      updateBag(bag.bagId, {
                                        priceMode: e.target.value as "unit_price" | "amount",
                                      })
                                    }
                                  >
                                    <option value="unit_price">单价</option>
                                    <option value="amount">总额</option>
                                  </select>
                                )}
                                <input
                                  className="input input-sm mono"
                                  value={
                                    bag.mode === "opening" || bag.priceMode === "unit_price"
                                      ? bag.unitPrice
                                      : bag.amount
                                  }
                                  onChange={(e) =>
                                    updateBag(
                                      bag.bagId,
                                      bag.mode === "opening" || bag.priceMode === "unit_price"
                                        ? { unitPrice: e.target.value }
                                        : { amount: e.target.value },
                                    )
                                  }
                                  placeholder="免费填 0"
                                />
                              </div>
                            </label>
                            <label className="field">
                              <span className="field-label">来源 / 备注</span>
                              <input
                                className="input input-sm"
                                value={bag.source}
                                onChange={(e) => updateBag(bag.bagId, { source: e.target.value })}
                                placeholder={bag.mode === "opening" ? "期初盘点" : "单据号/说明"}
                              />
                            </label>
                          </>
                        )}
                      </div>

                      {zeroRequired && (
                        <label className="check-label">
                          <input
                            type="checkbox"
                            checked={bag.confirmZeroPrice}
                            onChange={(e) =>
                              updateBag(bag.bagId, { confirmZeroPrice: e.target.checked })
                            }
                          />
                          <span>确认本笔为零元收货（免费样品）</span>
                        </label>
                      )}

                      {isCumulativeOver && selectedLine && (
                        <div className="banner banner-warning">
                          <span>
                            队列中多袋合并后总数量 ({totalQueuedForLine}) 将超出本行当前待收量 ({selectedLine.outstanding})，请核对是否超出订购数。
                          </span>
                        </div>
                      )}

                      {isOverLine && selectedLine && (
                        <div className="banner banner-warning" style={{ flexDirection: "column", gap: "8px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>
                            <AlertTriangle size={15} />
                            超出订单行待收量 ({selectedLine.outstanding} 颗)，多出 {enteredQty - selectedLine.outstanding} 颗
                          </div>
                          <label className="check-label">
                            <input
                              type="checkbox"
                              checked={bag.splitOverDelivery}
                              onChange={(e) =>
                                updateBag(bag.bagId, { splitOverDelivery: e.target.checked })
                              }
                            />
                            <span>
                              按待收 {selectedLine.outstanding} 颗核销订单，超出 {enteredQty - selectedLine.outstanding} 颗另行登记手工收货差异
                            </span>
                          </label>
                          {bag.splitOverDelivery && (
                            <label className="field" style={{ maxWidth: "240px" }}>
                              <span className="field-label">超收差异入账单价 (元)</span>
                              <input
                                className="input input-sm mono"
                                value={bag.overDeliveryUnitPrice}
                                onChange={(e) =>
                                  updateBag(bag.bagId, { overDeliveryUnitPrice: e.target.value })
                                }
                                placeholder="例如 0.015，免费填 0"
                              />
                            </label>
                          )}
                        </div>
                      )}

                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void confirmSingleBag(bag)}
                        >
                          确认本袋入账
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
