import { useEffect, useState } from "react";
import { Upload } from "lucide-react";
import { api, createIdempotencyKey, formatError } from "../../api/client";
import type { SnapshotView } from "../../api/types";
import { decodeBase64Preview, fileToBase64 } from "../../utils/format";
import { Modal } from "../Modal";
import { useToast } from "../ToastContext";

interface BomImportModalProps {
  open: boolean;
  onClose: () => void;
  projectId: number;
  versionId: number;
  versionCode: string;
  edaProject?: string | null;
  onImported: (snapshot: SnapshotView) => void;
}

const BOM_COLUMN_LABELS: Record<string, string> = {
  sku: "立创商品编号 (C 编号)",
  name: "元件名称",
  model: "规格型号 (MPN)",
  package: "封装",
  reference: "位号",
  physical_reference: "物理位号",
  quantity: "单板数量",
  assembled: "是否装配",
  dnp: "DNP 不装配标记",
  in_bom: "是否加入 BOM",
};

export function BomImportModal({
  open,
  onClose,
  projectId,
  versionId,
  versionCode,
  edaProject,
  onImported,
}: BomImportModalProps) {
  const { pushToast } = useToast();
  const [scope, setScope] = useState("main");
  const [variant, setVariant] = useState("default");
  const [assemblyFiltered, setAssemblyFiltered] = useState(false);
  const [encoding, setEncoding] = useState<"utf-8-sig" | "utf-8" | "gb18030">("utf-8-sig");
  const [csvText, setCsvText] = useState("");
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [showColumnMapping, setShowColumnMapping] = useState(false);
  const [idemKey, setIdemKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setScope("main");
    setVariant("default");
    setAssemblyFiltered(false);
    setEncoding("utf-8-sig");
    setCsvText("");
    setFileBase64(null);
    setFileName("");
    setColumns({});
    setShowColumnMapping(false);
    setIdemKey(createIdempotencyKey());
    setError("");
  }, [open, versionId]);

  const effectiveCsvText = fileBase64 ? decodeBase64Preview(fileBase64, encoding) : csvText;

  const detectedHeaders = (() => {
    const firstLine = effectiveCsvText.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (!firstLine) return [];
    return firstLine.split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  })();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!effectiveCsvText.trim()) {
      setError("请上传 BOM CSV 文件或粘贴 BOM 内容。");
      return;
    }
    const cleanCols: Record<string, string> = {};
    for (const [k, v] of Object.entries(columns)) {
      if (v.trim()) cleanCols[k] = v.trim();
    }

    setBusy(true);
    try {
      const snap = await api.importBomSnapshot(
        projectId,
        versionId,
        {
          scope: scope.trim() || "main",
          variant: variant.trim() || "default",
          editor_project: edaProject || null,
          assembly_filtered: assemblyFiltered,
          csv_text: effectiveCsvText,
          columns: cleanCols,
        },
        idemKey,
      );
      pushToast(
        snap.issues.length > 0
          ? `已导入快照 #${snap.id}，包含 ${snap.issues.length} 条待核对项`
          : `已导入 BOM 快照 #${snap.id}（共 ${snap.parts.length} 种物料）`,
        snap.issues.length > 0 ? "info" : "success",
      );
      onImported(snap);
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={`导入单板 BOM 快照 · ${versionCode}`}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form="bom-import-form" className="btn btn-primary" disabled={busy}>
            {busy ? "解析导入中…" : "确认导入 BOM 快照"}
          </button>
        </>
      }
    >
      <form id="bom-import-form" onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {error && <div className="banner banner-danger">{error}</div>}

        <div className="form-grid">
          <label className="field">
            <span className="field-label">设计范围 (Scope)</span>
            <input
              id="bom-scope-input"
              className="input"
              value={scope}
              onChange={(e) => {
                setScope(e.target.value);
                setIdemKey(createIdempotencyKey());
              }}
              placeholder="例如 main / all schematic pages"
            />
          </label>
          <label className="field">
            <span className="field-label">装配变体 (Variant)</span>
            <input
              id="bom-variant-input"
              className="input"
              value={variant}
              onChange={(e) => {
                setVariant(e.target.value);
                setIdemKey(createIdempotencyKey());
              }}
              placeholder="例如 default / 标准版 / 精简版"
            />
          </label>
          <label className="field">
            <span className="field-label">CSV 文件编码</span>
            <select
              className="select"
              value={encoding}
              onChange={(e) => {
                setEncoding(e.target.value as "utf-8-sig" | "utf-8" | "gb18030");
                setIdemKey(createIdempotencyKey());
              }}
            >
              <option value="utf-8-sig">UTF-8 (含 BOM)</option>
              <option value="utf-8">UTF-8</option>
              <option value="gb18030">GB18030 / GBK</option>
            </select>
          </label>
        </div>

        <label className="check-label">
          <input
            type="checkbox"
            checked={assemblyFiltered}
            onChange={(e) => {
              setAssemblyFiltered(e.target.checked);
              setIdemKey(createIdempotencyKey());
            }}
          />
          <span>EDA 导出时已预先过滤不装配 (DNP) 元件（缺装配列的行默认视为装配）</span>
        </label>

        <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
          <label className="btn">
            <Upload size={14} />
            {fileName ? `已选：${fileName}` : "上传立创 EDA BOM .csv 文件"}
            <input
              id="bom-csv-file"
              type="file"
              accept=".csv,text/csv"
              style={{ display: "none" }}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setFileName(f.name);
                setFileBase64(await fileToBase64(f));
                setIdemKey(createIdempotencyKey());
              }}
            />
          </label>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowColumnMapping((v) => !v)}
          >
            {showColumnMapping ? "隐藏列映射" : "手动配置列映射 (可选)"}
          </button>
        </div>

        <label className="field">
          <span className="field-label">BOM CSV 文本内容（上传文件后将自动解码预览，也可直接粘贴编辑）</span>
          <textarea
            id="bom-csv-textarea"
            className="textarea mono"
            rows={6}
            value={effectiveCsvText}
            onChange={(e) => {
              setFileBase64(null);
              setFileName("");
              setCsvText(e.target.value);
              setIdemKey(createIdempotencyKey());
            }}
            placeholder={"立创商品编号,位号,是否装配,数量,名称\nC25804,\"R1,R2\",是,2,10k电阻"}
          />
        </label>

        {showColumnMapping && (
          <div style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)", padding: "10px" }}>
            <div style={{ fontSize: "12.5px", fontWeight: 600, marginBottom: "8px" }}>
              自定义 BOM 列名映射（留空则按标准列名自动识别）
            </div>
            <div className="form-grid">
              {Object.entries(BOM_COLUMN_LABELS).map(([field, label]) => (
                <label key={field} className="field">
                  <span className="field-label">{label}</span>
                  {detectedHeaders.length > 0 ? (
                    <select
                      className="select input-sm"
                      value={columns[field] ?? ""}
                      onChange={(e) => {
                        setColumns((prev) => ({ ...prev, [field]: e.target.value }));
                        setIdemKey(createIdempotencyKey());
                      }}
                    >
                      <option value="">（自动匹配）</option>
                      {detectedHeaders.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="input input-sm"
                      value={columns[field] ?? ""}
                      onChange={(e) => {
                        setColumns((prev) => ({ ...prev, [field]: e.target.value }));
                        setIdemKey(createIdempotencyKey());
                      }}
                      placeholder="源 CSV 列名"
                    />
                  )}
                </label>
              ))}
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}
