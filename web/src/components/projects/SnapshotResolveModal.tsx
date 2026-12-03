import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2 } from "lucide-react";
import { api, createIdempotencyKey, formatError } from "../../api/client";
import type { PartView, RowEdit, SnapshotView, SourceRow } from "../../api/types";
import { Badge } from "../Badge";
import { Modal } from "../Modal";
import { useToast } from "../ToastContext";

interface SnapshotResolveModalProps {
  open: boolean;
  onClose: () => void;
  snapshotId: number | null;
  onResolved: (snapshot: SnapshotView) => void;
}

interface RowDraft {
  sku: string;
  reference: string;
  physicalReference: string;
  quantity: string;
  state: "unchanged" | "assembled" | "dnp" | "exclude";
}

function initialStateForRow(row: SourceRow): "unchanged" | "assembled" | "dnp" | "exclude" {
  if (row.exclude) return "exclude";
  return "unchanged";
}

function refText(val: string | string[] | null | undefined): string {
  if (!val) return "";
  return Array.isArray(val) ? val.join(", ") : val;
}

export function SnapshotResolveModal({
  open,
  onClose,
  snapshotId,
  onResolved,
}: SnapshotResolveModalProps) {
  const { pushToast } = useToast();
  const [snapshot, setSnapshot] = useState<SnapshotView | null>(null);
  const [parts, setParts] = useState<PartView[]>([]);
  const [drafts, setDrafts] = useState<Record<number, RowDraft>>({});
  const [onlyIssues, setOnlyIssues] = useState(true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [idemKey, setIdemKey] = useState(createIdempotencyKey());

  const load = useCallback(async () => {
    if (!open || !snapshotId) return;
    setLoading(true);
    setError("");
    try {
      const [snap, partsList] = await Promise.all([api.getSnapshot(snapshotId), api.listParts()]);
      setSnapshot(snap);
      setParts(partsList);
      setOnlyIssues(snap.issues.length > 0);
      const next: Record<number, RowDraft> = {};
      for (const row of snap.rows) {
        next[row.line] = {
          sku: row.sku ?? "",
          reference: refText(row.reference),
          physicalReference: refText(row.physical_reference),
          quantity: row.quantity !== null && row.quantity !== undefined ? String(row.quantity) : "",
          state: initialStateForRow(row),
        };
      }
      setDrafts(next);
      setIdemKey(createIdempotencyKey());
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [open, snapshotId]);

  useEffect(() => {
    void load();
  }, [load]);

  const issueByLine = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const issue of snapshot?.issues ?? []) {
      const list = map.get(issue.line) ?? [];
      list.push(issue.message);
      map.set(issue.line, list);
    }
    return map;
  }, [snapshot]);

  const dirtyEdits = useMemo((): RowEdit[] => {
    if (!snapshot) return [];
    const edits: RowEdit[] = [];
    for (const row of snapshot.rows) {
      const d = drafts[row.line];
      if (!d) continue;
      const patch: RowEdit = { line: row.line, exclude: row.exclude };
      let changed = false;

      if (d.sku.trim() !== (row.sku ?? "").trim()) {
        patch.sku = d.sku.trim() || null;
        changed = true;
      }
      if (d.reference.trim() !== refText(row.reference).trim()) {
        patch.reference = d.reference.trim() || null;
        changed = true;
      }
      if (d.physicalReference.trim() !== refText(row.physical_reference).trim()) {
        patch.physical_reference = d.physicalReference.trim() || null;
        changed = true;
      }
      const origQty = row.quantity !== null && row.quantity !== undefined ? String(row.quantity) : "";
      if (d.quantity.trim() !== origQty.trim()) {
        patch.quantity = d.quantity.trim() || null;
        changed = true;
      }
      if (d.state === "assembled") {
        patch.assembled = true;
        patch.dnp = false;
        patch.exclude = false;
        changed = true;
      } else if (d.state === "dnp") {
        patch.assembled = false;
        patch.dnp = true;
        patch.exclude = false;
        changed = true;
      } else if (d.state === "exclude" && !row.exclude) {
        patch.exclude = true;
        changed = true;
      }

      if (changed) {
        edits.push(patch);
      }
    }
    return edits;
  }, [snapshot, drafts]);

  const handleSave = async () => {
    if (!snapshot || dirtyEdits.length === 0) return;
    setSaving(true);
    setError("");
    try {
      const resolved = await api.resolveSnapshot(snapshot.id, dirtyEdits, idemKey);
      pushToast(
        resolved.issues.length === 0
          ? `已生成完整快照 #${resolved.id}，可直接开立制作批次`
          : `已生成新快照 #${resolved.id}，尚余 ${resolved.issues.length} 条待核对项`,
        resolved.issues.length === 0 ? "success" : "info",
      );
      onResolved(resolved);
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSaving(false);
    }
  };

  const rowsToShow = useMemo(() => {
    if (!snapshot) return [];
    if (!onlyIssues) return snapshot.rows;
    return snapshot.rows.filter((r) => issueByLine.has(r.line));
  }, [snapshot, onlyIssues, issueByLine]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={snapshot ? `BOM 快照 #${snapshot.id} 行明细与待核对项修复` : "BOM 快照明细"}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            关闭
          </button>
          <button
            type="button"
            id="btn-save-bom-resolve"
            className="btn btn-primary"
            disabled={saving || dirtyEdits.length === 0}
            onClick={() => void handleSave()}
          >
            {saving ? "保存并重算中…" : `保存 ${dirtyEdits.length} 行修改并生成新快照`}
          </button>
        </>
      }
    >
      {loading && !snapshot ? (
        <div className="empty-state">正在加载 BOM 快照行…</div>
      ) : (
        snapshot && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <datalist id="partstow-sku-datalist">
              {parts.map((p) => (
                <option key={p.id} value={p.sku}>
                  {p.name} {p.model}
                </option>
              ))}
            </datalist>

            <div className={`banner ${snapshot.issues.length > 0 ? "banner-warning" : "banner-success"}`}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                {snapshot.issues.length > 0 ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
                <span>
                  {snapshot.issues.length > 0
                    ? `共 ${snapshot.issues.length} 条待核对异常，补齐 C 编号、确认装配状态或排除冲突行后将生成新快照。`
                    : `本快照无异常待核对项，共聚合 ${snapshot.parts.length} 种有效单板物料。`}
                </span>
              </div>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={onlyIssues}
                  onChange={(e) => setOnlyIssues(e.target.checked)}
                />
                <span>仅看异常行 ({issueByLine.size})</span>
              </label>
            </div>

            {error && <div className="banner banner-danger">{error}</div>}

            <div className="table-wrap" style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>行</th>
                    <th>原始信息 / 错误提示</th>
                    <th>C 编号 (SKU)</th>
                    <th>位号 / 物理位号</th>
                    <th style={{ width: "86px" }}>单板数</th>
                    <th style={{ width: "160px" }}>装配状态确认</th>
                  </tr>
                </thead>
                <tbody>
                  {rowsToShow.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="empty-state">
                        当前筛选视图无行数据。取消「仅看异常行」可查看全部 {snapshot.rows.length} 行。
                      </td>
                    </tr>
                  ) : (
                    rowsToShow.map((row) => {
                      const d = drafts[row.line];
                      const problems = issueByLine.get(row.line) ?? [];
                      if (!d) return null;
                      return (
                        <tr key={row.line} className={problems.length > 0 ? "row-danger" : ""}>
                          <td className="mono">{row.line}</td>
                          <td style={{ minWidth: "200px" }}>
                            <div style={{ fontWeight: 600 }}>
                              {row.name || String(row.raw?.["名称"] || row.raw?.["Comment"] || "—")}
                            </div>
                            <div className="mono" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                              {[row.model, row.package].filter(Boolean).join(" · ")}
                            </div>
                            {problems.map((msg, i) => (
                              <div key={i} style={{ color: "var(--status-danger)", fontSize: "12px", marginTop: "2px" }}>
                                • {msg}
                              </div>
                            ))}
                            {row.exclude && <Badge>已排除</Badge>}
                          </td>
                          <td style={{ minWidth: "130px" }}>
                            <input
                              list="partstow-sku-datalist"
                              className="input input-sm mono"
                              value={d.sku}
                              onChange={(e) => {
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.line]: { ...prev[row.line], sku: e.target.value },
                                }));
                                setIdemKey(createIdempotencyKey());
                              }}
                              placeholder="C 编号"
                            />
                          </td>
                          <td style={{ minWidth: "145px" }}>
                            <input
                              className="input input-sm mono"
                              value={d.reference}
                              onChange={(e) => {
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.line]: { ...prev[row.line], reference: e.target.value },
                                }));
                                setIdemKey(createIdempotencyKey());
                              }}
                              placeholder="位号"
                            />
                            <input
                              className="input input-sm mono"
                              style={{ marginTop: "4px" }}
                              value={d.physicalReference}
                              onChange={(e) => {
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.line]: { ...prev[row.line], physicalReference: e.target.value },
                                }));
                                setIdemKey(createIdempotencyKey());
                              }}
                              placeholder="物理位号 (可选)"
                            />
                          </td>
                          <td>
                            <input
                              className="input input-sm mono"
                              value={d.quantity}
                              onChange={(e) => {
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.line]: { ...prev[row.line], quantity: e.target.value },
                                }));
                                setIdemKey(createIdempotencyKey());
                              }}
                              placeholder="数量"
                            />
                          </td>
                          <td>
                            <select
                              className="select input-sm"
                              value={d.state}
                              onChange={(e) => {
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.line]: {
                                    ...prev[row.line],
                                    state: e.target.value as RowDraft["state"],
                                  },
                                }));
                                setIdemKey(createIdempotencyKey());
                              }}
                            >
                              <option value="unchanged">保持原标记</option>
                              <option value="assembled">确认装配 (Fitted)</option>
                              <option value="dnp">不装配 (DNP)</option>
                              <option value="exclude">排除此行</option>
                            </select>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}
    </Modal>
  );
}
