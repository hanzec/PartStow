import { useEffect, useState } from "react";
import { api, formatError } from "../../api/client";
import type { PartView } from "../../api/types";
import { isValidSku, normalizeSkuInput } from "../../utils/format";
import { Modal } from "../Modal";
import { useToast } from "../ToastContext";

interface PartFormModalProps {
  open: boolean;
  onClose: () => void;
  part?: PartView | null;
  initialSku?: string;
  onSaved: (part: PartView) => void;
}

export function PartFormModal({ open, onClose, part, initialSku = "", onSaved }: PartFormModalProps) {
  const { pushToast } = useToast();
  const isEdit = Boolean(part);
  const [sku, setSku] = useState("");
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  const [packageName, setPackageName] = useState("");
  const [location, setLocation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    if (part) {
      setSku(part.sku);
      setName(part.name);
      setModel(part.model);
      setPackageName(part.package);
      setLocation(part.location);
    } else {
      setSku(initialSku);
      setName("");
      setModel("");
      setPackageName("");
      setLocation("");
    }
  }, [open, part, initialSku]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!isEdit && !isValidSku(sku)) {
      setError("立创商品编号应以 C 开头并紧跟数字，例如 C25804。");
      return;
    }
    setSubmitting(true);
    try {
      const saved = isEdit
        ? await api.editPart(part!.id, {
            name: name.trim(),
            model: model.trim(),
            package: packageName.trim(),
            location: location.trim(),
          })
        : await api.createPart({
            sku: normalizeSkuInput(sku),
            name: name.trim(),
            model: model.trim(),
            package: packageName.trim(),
            location: location.trim(),
          });
      pushToast(isEdit ? `已更新 ${saved.sku} 信息` : `已建档元件 ${saved.sku}`, "success");
      onSaved(saved);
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
      title={isEdit ? `编辑元件 · ${part?.sku}` : "新建元件 SKU"}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button type="submit" form="part-form" className="btn btn-primary" disabled={submitting}>
            {submitting ? "保存中…" : isEdit ? "保存修改" : "创建元件"}
          </button>
        </>
      }
    >
      <form id="part-form" onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {error && <div className="banner banner-danger">{error}</div>}
        <div className="form-grid">
          <label className="field">
            <span className="field-label">立创商品编号 (C 编号) *</span>
            <input
              id="part-sku-input"
              className="input mono"
              value={sku}
              onChange={(e) => setSku(e.target.value)}
              disabled={isEdit}
              placeholder="例如 C25804"
              required
            />
          </label>
          <label className="field">
            <span className="field-label">库位 / 料盒位置</span>
            <input
              id="part-location-input"
              className="input"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="例如 A-01 / 贴片柜 3 层"
            />
          </label>
        </div>

        <label className="field">
          <span className="field-label">元件名称</span>
          <input
            id="part-name-input"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如 10 kΩ 贴片电阻"
          />
        </label>

        <div className="form-grid">
          <label className="field">
            <span className="field-label">规格型号 (MPN)</span>
            <input
              id="part-model-input"
              className="input mono"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="例如 0402WGF1002TCE"
            />
          </label>
          <label className="field">
            <span className="field-label">封装</span>
            <input
              id="part-package-input"
              className="input mono"
              value={packageName}
              onChange={(e) => setPackageName(e.target.value)}
              placeholder="例如 0402 / SOP-8"
            />
          </label>
        </div>
      </form>
    </Modal>
  );
}
