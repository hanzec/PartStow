import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ClipboardCheck, Plus } from "lucide-react";
import { api, formatError } from "../api/client";
import type { BatchView, ProjectView, SnapshotSummary, VersionView } from "../api/types";
import { BATCH_STATUS_META } from "../utils/format";
import { Badge } from "../components/Badge";
import { Modal } from "../components/Modal";
import { useToast } from "../components/ToastContext";

export function BatchesPage() {
  const navigate = useNavigate();
  const { pushToast } = useToast();

  const [batches, setBatches] = useState<BatchView[]>([]);
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [versionsById, setVersionsById] = useState<Map<number, VersionView>>(new Map());
  const [versionsByProject, setVersionsByProject] = useState<Map<number, VersionView[]>>(new Map());
  const [statusFilter, setStatusFilter] = useState<"" | "open" | "closed" | "cancelled">("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Create Batch modal
  const [createOpen, setCreateOpen] = useState(false);
  const [selProjectId, setSelProjectId] = useState<number>(0);
  const [selVersionId, setSelVersionId] = useState<number>(0);
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [selSnapshotId, setSelSnapshotId] = useState<number>(0);
  const [sets, setSets] = useState("1");
  const [batchName, setBatchName] = useState("制作批次");
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [batList, projList] = await Promise.all([
        api.listBatches({ status: statusFilter || undefined }),
        api.listProjects(),
      ]);
      setBatches(batList);
      setProjects(projList);
      const verLists = await Promise.all(projList.map((p) => api.listVersions(p.id)));
      const vById = new Map<number, VersionView>();
      const vByProj = new Map<number, VersionView[]>();
      projList.forEach((p, idx) => {
        const list = verLists[idx] ?? [];
        vByProj.set(p.id, list);
        list.forEach((v) => vById.set(v.id, v));
      });
      setVersionsById(vById);
      setVersionsByProject(vByProj);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!createOpen || !selProjectId || !selVersionId) {
      setSnapshots([]);
      setSelSnapshotId(0);
      return;
    }
    void api
      .listSnapshots(selProjectId, selVersionId)
      .then((list) => {
        setSnapshots(list);
        const clean = list.find((s) => s.issues.length === 0);
        setSelSnapshotId(clean?.id ?? 0);
      })
      .catch(() => setSnapshots([]));
  }, [createOpen, selProjectId, selVersionId]);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const openCreateModal = () => {
    const firstProj = projects[0];
    const firstVers = firstProj ? versionsByProject.get(firstProj.id) ?? [] : [];
    setSelProjectId(firstProj?.id ?? 0);
    setSelVersionId(firstVers[0]?.id ?? 0);
    setSets("1");
    setBatchName("制作批次");
    setCreateErr("");
    setCreateOpen(true);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateErr("");
    if (!selVersionId || !selSnapshotId) {
      setCreateErr("请选择项目版本及一个无待核对异常的 BOM 快照。");
      return;
    }
    const setsNum = Number(sets);
    if (!Number.isInteger(setsNum) || setsNum <= 0) {
      setCreateErr("制板套数须为正整数。");
      return;
    }
    setCreateBusy(true);
    try {
      const created = await api.createBatch({
        version_id: selVersionId,
        snapshot_id: selSnapshotId,
        sets: setsNum,
        name: batchName.trim() || "制作批次",
      });
      pushToast(`已创建批次「${created.name}」`, "success");
      setCreateOpen(false);
      navigate(`/batches/${created.id}`);
    } catch (err) {
      setCreateErr(formatError(err));
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">备料与领退料</h1>
          <p className="page-subtitle">
            按项目版本与 BOM 快照建立制作批次，管理元件预留、缺口采购 CSV 导出、整批领料与按原单退料
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            id="btn-new-batch"
            className="btn btn-primary"
            onClick={openCreateModal}
            disabled={projects.length === 0}
          >
            <Plus size={15} />
            新建制作批次
          </button>
        </div>
      </div>

      {error && <div className="banner banner-danger">{error}</div>}

      <section className="sheet">
        <div className="toolbar">
          <div className="toolbar-group">
            <h2 className="sheet-title">
              <ClipboardCheck size={16} />
              制作批次列表 ({batches.length})
            </h2>
          </div>
          <div className="toolbar-group">
            {(["", "open", "closed", "cancelled"] as const).map((st) => (
              <button
                key={st || "all"}
                type="button"
                className={`btn btn-sm ${statusFilter === st ? "btn-primary" : ""}`}
                onClick={() => setStatusFilter(st)}
              >
                {st === "" ? "全部" : BATCH_STATUS_META[st].label}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>批次 ID</th>
                <th>批次名称</th>
                <th>所属项目 / 版本</th>
                <th>BOM 快照</th>
                <th className="num">套数</th>
                <th>状态</th>
                <th style={{ textAlign: "right" }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && batches.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-state">
                    正在加载制作批次…
                  </td>
                </tr>
              ) : batches.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-state">
                    暂无符合条件的制作批次。
                  </td>
                </tr>
              ) : (
                batches.map((b) => {
                  const ver = versionsById.get(b.version_id);
                  const proj = ver ? projectMap.get(ver.project_id) : undefined;
                  const meta = BATCH_STATUS_META[b.status] ?? { label: b.status, tone: "neutral" as const };
                  return (
                    <tr key={b.id}>
                      <td className="mono">#{b.id}</td>
                      <td>
                        <Link to={`/batches/${b.id}`} style={{ fontWeight: 700 }}>
                          {b.name}
                        </Link>
                      </td>
                      <td>
                        {proj ? (
                          <Link to={`/projects/${proj.id}`}>{proj.name}</Link>
                        ) : (
                          `版本 #${b.version_id}`
                        )}{" "}
                        / <span className="mono">{ver?.code ?? `#${b.version_id}`}</span>
                      </td>
                      <td className="mono">#{b.snapshot_id}</td>
                      <td className="num">{b.sets}</td>
                      <td>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <Link to={`/batches/${b.id}`} className="btn btn-sm btn-primary">
                          进入备料工作台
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

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新建制作批次"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateOpen(false)} disabled={createBusy}>
              取消
            </button>
            <button type="submit" form="create-batch-form" className="btn btn-primary" disabled={createBusy}>
              {createBusy ? "创建中…" : "创建并进入工作台"}
            </button>
          </>
        }
      >
        <form id="create-batch-form" onSubmit={handleCreate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {createErr && <div className="banner banner-danger">{createErr}</div>}
          <div className="form-grid">
            <label className="field">
              <span className="field-label">项目 *</span>
              <select
                className="select"
                value={selProjectId}
                onChange={(e) => {
                  const pid = Number(e.target.value);
                  setSelProjectId(pid);
                  const vers = versionsByProject.get(pid) ?? [];
                  setSelVersionId(vers[0]?.id ?? 0);
                }}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">项目版本 *</span>
              <select
                className="select"
                value={selVersionId}
                onChange={(e) => setSelVersionId(Number(e.target.value))}
              >
                {(versionsByProject.get(selProjectId) ?? []).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.code}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            <span className="field-label">BOM 快照（须无未解决待核对项）*</span>
            <select
              className="select"
              value={selSnapshotId}
              onChange={(e) => setSelSnapshotId(Number(e.target.value))}
            >
              <option value={0}>请选择 BOM 快照…</option>
              {snapshots.map((s) => (
                <option key={s.id} value={s.id} disabled={s.issues.length > 0}>
                  #{s.id} · {s.scope} / {s.variant} ({s.parts.length} SKU
                  {s.issues.length > 0 ? ` · ${s.issues.length} 项待核对不可用` : " · 就绪"})
                </option>
              ))}
            </select>
          </label>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">制板套数 *</span>
              <input
                type="number"
                min={1}
                step={1}
                className="input mono"
                value={sets}
                onChange={(e) => setSets(e.target.value)}
                required
              />
            </label>
            <label className="field">
              <span className="field-label">批次名称 *</span>
              <input
                className="input"
                value={batchName}
                onChange={(e) => setBatchName(e.target.value)}
                required
              />
            </label>
          </div>
        </form>
      </Modal>
    </div>
  );
}
