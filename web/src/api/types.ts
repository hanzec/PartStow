import type { components } from "./schema";

export type PartView = components["schemas"]["PartView"];
export type NewPart = components["schemas"]["NewPart"];
export type PartFields = components["schemas"]["PartFields"];
export type InventorySummary = components["schemas"]["InventorySummary"];
export type StockResult = components["schemas"]["StockResult"];
export type ReservationResult = components["schemas"]["ReservationResult"];
export type MultiIssueResult = components["schemas"]["MultiIssueResult"];
export type MovementView = components["schemas"]["MovementView"];
export type ReceiptInput = components["schemas"]["Receipt"];
export type PriceCorrection = components["schemas"]["PriceCorrection"];
export type StockCountInput = components["schemas"]["StockCount"];
export type UsageReport = components["schemas"]["UsageReport"];
export type SkuUsage = components["schemas"]["SkuUsage"];

export type OrderCSV = components["schemas"]["OrderCSV"];
export type OrderImportOut = components["schemas"]["OrderImportOut"];
export type ImportRowOut = components["schemas"]["ImportRowOut"];
export type OrderSummary = components["schemas"]["OrderSummary"];
export type OrderDetail = components["schemas"]["OrderDetail"];
export type OrderLineOut = components["schemas"]["OrderLineOut"];
export type ReceiptItem = components["schemas"]["ReceiptItem"];
export type ReceiveInput = components["schemas"]["Receive"];
export type ReceiptConfirmation = components["schemas"]["ReceiptConfirmation"];
export type ScanOut = components["schemas"]["ScanOut"];
export type ScannedLineOut = components["schemas"]["ScannedLineOut"];

export type ProjectView = components["schemas"]["ProjectView"];
export type ProjectInput = components["schemas"]["ProjectInput"];
export type ProjectUpdate = components["schemas"]["ProjectUpdate"];
export type VersionView = components["schemas"]["VersionView"];
export type VersionInput = components["schemas"]["VersionInput"];

export type SnapshotSummary = components["schemas"]["SnapshotSummary"];
export type SnapshotView = components["schemas"]["SnapshotView"];
export type SourceRow = components["schemas"]["SourceRow"];
export type RowProblem = components["schemas"]["RowProblem"];
export type RowEdit = components["schemas"]["RowEdit"];
export type SnapshotDifference = components["schemas"]["SnapshotDifference"];
export type BatchView = components["schemas"]["BatchView"];
export type CreateBatch = components["schemas"]["CreateBatch"];
export type ChangeBatch = components["schemas"]["ChangeBatch"];
export type PlanView = components["schemas"]["PlanView"];
export type PlanLine = components["schemas"]["PlanLine"];

export type AssetInfo = components["schemas"]["AssetInfo"];
export type AssetDetails = components["schemas"]["AssetDetails"];
export type AssetReport = components["schemas"]["AssetReport"];
export type CreateAsset = components["schemas"]["CreateAsset"];
export type ReceiveAsset = components["schemas"]["ReceiveAsset"];
export type UseAsset = components["schemas"]["UseAsset"];
export type ScrapAsset = components["schemas"]["ScrapAsset"];
export type MovementResult = components["schemas"]["MovementResult"];
export type UsageEntry = components["schemas"]["UsageEntry"];

export type TokenView = components["schemas"]["TokenView"];
export type IssuedToken = components["schemas"]["IssuedToken"];
export type TokenRequest = components["schemas"]["TokenRequest"];

export interface AuthMe {
  mode: "local" | "oauth" | "forward_auth";
  actor: string;
}

export interface CountConflictReservation {
  batch_id: number;
  quantity: number;
  version_id: number;
  project_id: number;
}
