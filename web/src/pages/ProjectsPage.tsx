import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FolderKanban, Plus } from "lucide-react";
import { api, formatError } from "../api/client";
import type { ProjectView } from "../api/types";
import { formatDateTime } from "../utils/format";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { useToast } from "../components/ToastContext";

export function ProjectsPage() {
  const navigate = useNavigate();
  const { pushToast } = useToast();
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [edaProject, setEdaProject] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formErr, setFormErr] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setProjects(await api.listProjects());
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormErr("");
    if (!name.trim()) {
      setFormErr("请填写项目名称。");
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.createProject({
        name: name.trim(),
        description: desc.trim(),
        eda_project: edaProject.trim() || null,
      });
      pushToast(`已创建项目「${created.name}」`, "success");
      setCreateOpen(false);
      setName("");
      setDesc("");
      setEdaProject("");
      navigate(`/projects/${created.id}`);
    } catch (err) {
      setFormErr(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">项目与版本</h1>
          <p className="page-subtitle">
            管理硬件项目、设计修订版本（Rev A / Rev B）、BOM 快照、按版本对比用料与打样资产
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            id="btn-new-project"
            className="btn btn-primary"
            onClick={() => {
              setFormErr("");
              setCreateOpen(true);
            }}
          >
            <Plus size={15} />
            新建项目
          </button>
        </div>
      </div>

      {error && <div className="banner banner-danger">{error}</div>}

      <section className="sheet">
        <div className="sheet-header">
          <h2 className="sheet-title">
            <FolderKanban size={16} />
            全部硬件项目 ({projects.length})
          </h2>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>项目名称</th>
                <th>项目说明</th>
                <th>EasyEDA 绑定工程</th>
                <th>创建时间</th>
                <th style={{ textAlign: "right" }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && projects.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty-state">
                    正在加载项目列表…
                  </td>
                </tr>
              ) : projects.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty-state">
                    尚无硬件项目，请点击「新建项目」开始建立产品档案与版本。
                  </td>
                </tr>
              ) : (
                projects.map((p) => (
                  <tr key={p.id}>
                    <td className="mono">{p.id}</td>
                    <td>
                      <Link to={`/projects/${p.id}`} style={{ fontWeight: 700, fontSize: "14px" }}>
                        {p.name}
                      </Link>
                    </td>
                    <td style={{ color: "var(--ink-secondary)" }}>{p.description || "—"}</td>
                    <td>
                      {p.eda_project ? (
                        <Badge tone="teal">{p.eda_project}</Badge>
                      ) : (
                        <span style={{ color: "var(--ink-muted)" }}>未绑定</span>
                      )}
                    </td>
                    <td className="mono">{formatDateTime(p.created_at)}</td>
                    <td style={{ textAlign: "right" }}>
                      <Link to={`/projects/${p.id}`} className="btn btn-sm btn-primary">
                        打开工作区
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建硬件项目"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateOpen(false)} disabled={submitting}>
              取消
            </button>
            <button type="submit" form="create-project-form" className="btn btn-primary" disabled={submitting}>
              {submitting ? "创建中…" : "确认创建"}
            </button>
          </>
        }
      >
        <form id="create-project-form" onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {formErr && <div className="banner banner-danger">{formErr}</div>}
          <label className="field">
            <span className="field-label">项目名称 *</span>
            <input
              id="project-name-input"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 温控板"
              required
            />
          </label>
          <label className="field">
            <span className="field-label">EasyEDA Pro 工程标识（可选，可在插件绑定时自动或手动匹配）</span>
            <input
              id="project-eda-input"
              className="input mono"
              value={edaProject}
              onChange={(e) => setEdaProject(e.target.value)}
              placeholder="例如 eda-thermostat-01"
            />
          </label>
          <label className="field">
            <span className="field-label">项目说明</span>
            <textarea
              className="textarea"
              rows={3}
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="项目用途或硬件架构简介…"
            />
          </label>
        </form>
      </Modal>
    </div>
  );
}
