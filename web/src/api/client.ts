import { isTauriRuntime, saveDesktopExportFile, transportFetch } from "./transport";
import type {
  AssetDetails,
  AssetInfo,
  AssetReport,
  AuthMe,
  BatchView,
  ChangeBatch,
  CreateAsset,
  CreateBatch,
  InventorySummary,
  IssuedToken,
  MovementResult,
  MovementView,
  MultiIssueResult,
  NewPart,
  OrderCSV,
  OrderDetail,
  OrderImportOut,
  OrderSummary,
  PartFields,
  PartView,
  PlanView,
  PriceCorrection,
  ProjectInput,
  ProjectUpdate,
  ProjectView,
  ReceiptConfirmation,
  ReceiptInput,
  ReceiveAsset,
  ReceiveInput,
  ReservationResult,
  RowEdit,
  ScanOut,
  ScrapAsset,
  SnapshotDifference,
  SnapshotSummary,
  SnapshotView,
  StockCountInput,
  StockResult,
  TokenRequest,
  TokenView,
  UsageReport,
  UseAsset,
  VersionInput,
  VersionView,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(status: number, detail: unknown, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

export function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const rand = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
  return `${rand()}${rand()}-${rand()}-4${rand().slice(1)}-a${rand().slice(1)}-${rand()}${rand()}${rand()}`;
}

export function extractErrorMessage(detail: unknown, fallback = "请求失败，请重试。"): string {
  if (typeof detail === "string" && detail.trim()) {
    return detail;
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0] as { loc?: unknown[]; msg?: string };
    const loc = Array.isArray(first?.loc) ? first.loc.filter((x) => x !== "body").join(".") : "";
    if (first?.msg) {
      return loc ? `${loc}: ${first.msg}` : first.msg;
    }
  }
  if (detail && typeof detail === "object") {
    const obj = detail as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.trim()) {
      return obj.message;
    }
    if (typeof obj.detail === "string" && obj.detail.trim()) {
      return obj.detail;
    }
  }
  return fallback;
}

export function formatError(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "网络或服务异常，请稍后重试。";
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  idempotencyKey?: string;
  needsIdempotency?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET") {
    headers["X-PartStow-Request"] = "1";
    if (options.needsIdempotency !== false) {
      headers["Idempotency-Key"] = options.idempotencyKey ?? createIdempotencyKey();
    }
  }

  const response = await transportFetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const detail =
      parsed && typeof parsed === "object" && "detail" in parsed
        ? (parsed as { detail: unknown }).detail
        : parsed;
    const message = extractErrorMessage(detail, `HTTP ${response.status}`);
    throw new ApiError(response.status, detail, message);
  }

  return parsed as T;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      sp.set(k, String(v));
    }
  }
  const encoded = sp.toString();
  return encoded ? `?${encoded}` : "";
}

export const api = {
  // Auth
  me: () => request<AuthMe>("/api/auth/me"),
  logout: () => request<{ mode?: string; logout_url?: string }>("/api/auth/logout", { method: "POST", needsIdempotency: false }),
  listPluginTokens: () => request<TokenView[]>("/api/auth/plugin-tokens"),
  createPluginToken: (data: TokenRequest) =>
    request<IssuedToken>("/api/auth/plugin-tokens", { method: "POST", body: data, needsIdempotency: false }),
  revokePluginToken: (tokenId: number) =>
    request<void>(`/api/auth/plugin-tokens/${tokenId}`, { method: "DELETE", needsIdempotency: false }),

  // Inventory & Parts
  inventorySummary: () => request<InventorySummary>("/api/inventory/summary"),
  listParts: (params: { q?: string; unavailable?: boolean } = {}) =>
    request<PartView[]>(`/api/parts${qs({ q: params.q, unavailable: params.unavailable ? "true" : undefined })}`),
  getPart: (partId: number) => request<PartView>(`/api/parts/${partId}`),
  createPart: (data: NewPart, key?: string) =>
    request<PartView>("/api/parts", { method: "POST", body: data, idempotencyKey: key }),
  editPart: (partId: number, data: Partial<PartFields>, key?: string) =>
    request<PartView>(`/api/parts/${partId}`, { method: "PATCH", body: data, idempotencyKey: key }),
  deletePart: (partId: number, key?: string) =>
    request<{ id: number }>(`/api/parts/${partId}`, { method: "DELETE", idempotencyKey: key }),
  receivePart: (partId: number, data: ReceiptInput, key?: string) =>
    request<StockResult>(`/api/parts/${partId}/receive`, { method: "POST", body: data, idempotencyKey: key }),
  correctPartPrice: (partId: number, movementId: number, data: PriceCorrection, key?: string) =>
    request<StockResult>(`/api/parts/${partId}/movements/${movementId}/correct-price`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  countPart: (partId: number, data: StockCountInput, key?: string) =>
    request<StockResult>(`/api/parts/${partId}/count`, { method: "POST", body: data, idempotencyKey: key }),
  partMovements: (
    partId: number,
    params: { kind?: string; date_from?: string; date_to?: string; batch_id?: number } = {},
  ) => request<MovementView[]>(`/api/parts/${partId}/movements${qs(params)}`),

  // Orders & Scan
  previewOrderImport: (data: Partial<OrderCSV>) =>
    request<OrderImportOut>("/api/orders/import/preview", { method: "POST", body: data, needsIdempotency: false }),
  confirmOrderImport: (data: Partial<OrderCSV>, key?: string) =>
    request<OrderImportOut>("/api/orders/import", { method: "POST", body: data, idempotencyKey: key }),
  listOrders: (params: { number?: string; offset?: number; limit?: number } = {}) =>
    request<OrderSummary[]>(`/api/orders${qs(params)}`),
  getOrder: (orderId: number) => request<OrderDetail>(`/api/orders/${orderId}`),
  receiveOrder: (orderId: number, data: ReceiveInput, key?: string) =>
    request<ReceiptConfirmation>(`/api/orders/${orderId}/receipts`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  resolveScan: (data: { label: string; selected_sku?: string | null; order_id?: number | null }) =>
    request<ScanOut>("/api/scan/resolve", { method: "POST", body: data, needsIdempotency: false }),

  // Projects & Versions
  listProjects: (edaProject?: string) =>
    request<ProjectView[]>(`/api/projects${qs({ eda_project: edaProject })}`),
  getProject: (projectId: number) => request<ProjectView>(`/api/projects/${projectId}`),
  createProject: (data: ProjectInput, key?: string) =>
    request<ProjectView>("/api/projects", { method: "POST", body: data, idempotencyKey: key }),
  updateProject: (projectId: number, data: ProjectUpdate, key?: string) =>
    request<ProjectView>(`/api/projects/${projectId}`, { method: "PATCH", body: data, idempotencyKey: key }),
  listVersions: (projectId: number) => request<VersionView[]>(`/api/projects/${projectId}/versions`),
  createVersion: (projectId: number, data: VersionInput, key?: string) =>
    request<VersionView>(`/api/projects/${projectId}/versions`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  projectUsage: (
    projectId: number,
    params: { version_id?: number; batch_id?: number; date_from?: string; date_to?: string } = {},
  ) => request<UsageReport>(`/api/projects/${projectId}/usage${qs(params)}`),

  // BOM Snapshots, Plans, Batches
  listSnapshots: (projectId: number, versionId: number) =>
    request<SnapshotSummary[]>(`/api/projects/${projectId}/versions/${versionId}/bom-snapshots`),
  importBomSnapshot: (
    projectId: number,
    versionId: number,
    data: {
      scope?: string;
      variant?: string;
      editor_project?: string | null;
      assembly_filtered?: boolean;
      csv_text?: string | null;
      columns?: Record<string, string>;
      rows?: Array<Record<string, unknown>> | null;
    },
    key?: string,
  ) =>
    request<SnapshotView>(`/api/projects/${projectId}/versions/${versionId}/bom-snapshots`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  getSnapshot: (snapshotId: number) => request<SnapshotView>(`/api/bom-snapshots/${snapshotId}`),
  resolveSnapshot: (snapshotId: number, edits: RowEdit[], key?: string) =>
    request<SnapshotView>(`/api/bom-snapshots/${snapshotId}/resolve`, {
      method: "POST",
      body: { edits },
      idempotencyKey: key,
    }),
  compareSnapshots: (snapshotId: number, otherId: number) =>
    request<SnapshotDifference>(`/api/bom-snapshots/${snapshotId}/compare${qs({ other_id: otherId })}`),

  previewMaterialPlan: (data: { batch_id?: number; snapshot_id?: number; sets?: number }) =>
    request<PlanView>("/api/material-plans/preview", { method: "POST", body: data, needsIdempotency: false }),
  listBatches: (params: { version_id?: number; status?: "open" | "closed" | "cancelled" } = {}) =>
    request<BatchView[]>(`/api/batches${qs(params)}`),
  getBatch: (batchId: number) => request<BatchView>(`/api/batches/${batchId}`),
  createBatch: (data: CreateBatch, key?: string) =>
    request<BatchView>("/api/batches", { method: "POST", body: data, idempotencyKey: key }),
  changeBatch: (batchId: number, data: ChangeBatch, key?: string) =>
    request<BatchView>(`/api/batches/${batchId}`, { method: "PATCH", body: data, idempotencyKey: key }),
  reserveBatchPart: (batchId: number, data: { part_id: number; quantity: number }, key?: string) =>
    request<ReservationResult>(`/api/batches/${batchId}/reserve`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  releaseBatchPart: (batchId: number, data: { part_id: number; quantity: number }, key?: string) =>
    request<ReservationResult>(`/api/batches/${batchId}/release`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  issueBatchPart: (batchId: number, data: { part_id: number; quantity: number }, key?: string) =>
    request<StockResult>(`/api/batches/${batchId}/issue`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  issueManyBatchParts: (batchId: number, items: { part_id: number; quantity: number }[], key?: string) =>
    request<MultiIssueResult>(`/api/batches/${batchId}/issues`, {
      method: "POST",
      body: { items },
      idempotencyKey: key,
    }),
  returnBatchPart: (batchId: number, data: { movement_id: number; quantity: number }, key?: string) =>
    request<StockResult>(`/api/batches/${batchId}/return`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),

  checkHealth: async (): Promise<boolean> => {
    try {
      const response = await transportFetch("/health", { credentials: "same-origin" });
      return response.ok;
    } catch {
      return false;
    }
  },

  systemConfig: () =>
    request<{
      config_path: string | null;
      database_backend: string;
      database_url_masked: string;
      auth_mode: string;
    }>("/api/system/config"),

  downloadPurchaseCsv: async (
    batchId: number,
  ): Promise<{ filename: string; text: string; saved?: boolean; savedPath?: string | null }> => {
    const response = await transportFetch(`/api/batches/${batchId}/purchase.csv`, {
      credentials: "same-origin",
    });
    if (!response.ok) {
      const text = await response.text();
      let detail: unknown = text;
      try {
        detail = JSON.parse(text).detail;
      } catch {
        // plain text
      }
      throw new ApiError(response.status, detail, extractErrorMessage(detail, `HTTP ${response.status}`));
    }
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const text = new TextDecoder("utf-8").decode(bytes);
    const filename = `batch-${batchId}-purchase.csv`;
    if (isTauriRuntime()) {
      const saveRes = await saveDesktopExportFile(filename, bytes);
      return { filename, text, saved: saveRes.saved, savedPath: saveRes.path };
    }
    const blob = new Blob([buffer], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return { filename, text, saved: true };
  },

  // Project Assets
  projectAssets: (projectId: number) => request<AssetReport>(`/api/projects/${projectId}/assets`),
  versionAssets: (projectId: number, versionId: number) =>
    request<AssetReport>(`/api/projects/${projectId}/versions/${versionId}/assets`),
  createAsset: (projectId: number, versionId: number, data: CreateAsset, key?: string) =>
    request<AssetInfo>(`/api/projects/${projectId}/versions/${versionId}/assets`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  getAsset: (assetId: number) => request<AssetDetails>(`/api/assets/${assetId}`),
  receiveAsset: (assetId: number, data: ReceiveAsset, key?: string) =>
    request<AssetDetails["receipts"][number]>(`/api/assets/${assetId}/receipts`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  setStencilVersions: (assetId: number, versionIds: number[], key?: string) =>
    request<{ version_ids: number[] }>(`/api/assets/${assetId}/applicable-versions`, {
      method: "PUT",
      body: { version_ids: versionIds },
      idempotencyKey: key,
    }),
  useAsset: (assetId: number, data: UseAsset, key?: string) =>
    request<MovementResult>(`/api/assets/${assetId}/uses`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
  scrapAsset: (assetId: number, data: ScrapAsset, key?: string) =>
    request<MovementResult>(`/api/assets/${assetId}/scraps`, {
      method: "POST",
      body: data,
      idempotencyKey: key,
    }),
};
