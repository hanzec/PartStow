"""Immutable single-board BOMs, production batches and stock-aware purchase lists."""

import csv
import hashlib
import io
import json
import re
import unicodedata
from collections import defaultdict
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import JSON, CheckConstraint, ForeignKey, Integer, String, UniqueConstraint, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from .core import DB, Actor, Base, IdemKey, mutate, require_row
from .inventory import Movement, Reservation, batch_stock, normalize_sku, set_batch_reservations
from .orders import outstanding_by_sku
from .projects import Project, ProjectVersion

router = APIRouter(tags=["BOM and production"])
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Count = Annotated[int, Field(strict=True, gt=0, le=2_147_483_647)]
RefList = str | list[str] | None
MAX_ROWS = 20_000
MAX_PLAN = 2**63 - 1


class Snapshot(Base):
    __tablename__ = "bom_snapshots"
    __table_args__ = (UniqueConstraint("version_id", "digest"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    version_id: Mapped[int] = mapped_column(ForeignKey("project_versions.id"), index=True)
    digest: Mapped[str] = mapped_column(String(64))
    scope: Mapped[str] = mapped_column(String(160))
    variant: Mapped[str] = mapped_column(String(160))
    editor_project: Mapped[str | None] = mapped_column(String(160))
    assembly_filtered: Mapped[bool]
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("bom_snapshots.id"))
    rows: Mapped[list] = mapped_column(JSON)
    parts: Mapped[dict] = mapped_column(JSON)
    issues: Mapped[list] = mapped_column(JSON)


class Batch(Base):
    __tablename__ = "batches"
    __table_args__ = (CheckConstraint("sets > 0"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    version_id: Mapped[int] = mapped_column(ForeignKey("project_versions.id"), index=True)
    snapshot_id: Mapped[int] = mapped_column(ForeignKey("bom_snapshots.id"))
    name: Mapped[str] = mapped_column(String(160))
    sets: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(12), default="open")


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class BomRow(Input):
    sku: str | None = None
    name: str | None = None
    model: str | None = None
    package: str | None = None
    reference: RefList = None
    physical_reference: RefList = None
    quantity: str | Annotated[int, Field(strict=True)] | None = None
    assembled: str | bool | None = None
    dnp: str | bool | None = None
    in_bom: str | bool | None = None
    exclude: bool = False


class Import(Input):
    scope: Label = "main"
    variant: Label = "default"
    editor_project: Label | None = None
    assembly_filtered: bool = False
    rows: Annotated[list[BomRow], Field(max_length=MAX_ROWS)] | None = None
    csv_text: Annotated[str, Field(max_length=8_000_000)] | None = None
    columns: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def one_source(self):
        if (self.rows is None) == (self.csv_text is None):
            raise ValueError("supply either rows or csv_text")
        if self.rows is not None and self.columns:
            raise ValueError("columns applies to CSV imports")
        return self


class RowEdit(BomRow):
    line: Count


class Resolve(Input):
    edits: Annotated[list[RowEdit], Field(min_length=1, max_length=MAX_ROWS)]


class CreateBatch(Input):
    version_id: Count
    snapshot_id: Count
    sets: Count
    name: Label = "制作批次"


class ChangeBatch(Input):
    name: Label | None = None
    sets: Count | None = None
    snapshot_id: Count | None = None
    reservations: dict[int, Annotated[int, Field(strict=True, ge=0, le=MAX_PLAN)]] | None = None
    status: Literal["closed", "cancelled"] | None = None


class Preview(Input):
    batch_id: Count | None = None
    snapshot_id: Count | None = None
    sets: Count | None = None

    @model_validator(mode="after")
    def select_plan(self):
        if self.batch_id is not None:
            if self.snapshot_id is not None or self.sets is not None:
                raise ValueError("a batch already identifies the snapshot and number of sets")
        elif self.snapshot_id is None or self.sets is None:
            raise ValueError("supply batch_id or both snapshot_id and sets")
        return self


class SourceRow(BomRow):
    model_config = ConfigDict(extra="ignore")
    line: int
    raw: dict[str, Any]


class RowProblem(BaseModel):
    line: int
    message: str


class SingleBoardPart(BaseModel):
    sku: str
    quantity: int


class SnapshotSummary(BaseModel):
    id: int
    version_id: int
    scope: str
    variant: str
    editor_project: str | None
    assembly_filtered: bool
    parent_id: int | None
    issues: list[RowProblem]
    parts: list[SingleBoardPart]


class SnapshotView(SnapshotSummary):
    rows: list[SourceRow]


class SkuDifference(BaseModel):
    sku: str
    before: int
    after: int


class SnapshotDifference(BaseModel):
    before_id: int
    after_id: int
    changes: list[SkuDifference]
    before_issues: list[RowProblem]
    after_issues: list[RowProblem]


class BatchView(CreateBatch):
    id: int
    status: Literal["open", "closed", "cancelled"]


class PlanLine(BaseModel):
    sku: str
    part_id: int | None
    per_board: int
    planned: int
    remaining: int
    net_used: int
    available: int
    reserved: int
    outstanding: int
    shortage: int


class PlanView(BaseModel):
    snapshot_id: int
    version_id: int
    batch_id: int | None
    sets: int
    calculated_at: datetime
    issues: list[RowProblem]
    rows: list[PlanLine]


HEADERS = {
    "sku": (
        "sku",
        "supplier part",
        "supplier part number",
        "lcsc",
        "lcsc part #",
        "lcsc part number",
        "立创编号",
        "立创商品编号",
        "供应商编号",
        "商品编号",
        "物料编码",
    ),
    "name": ("name", "comment", "名称", "元件名称"),
    "model": ("model", "manufacturer part", "mpn", "型号", "制造商料号"),
    "package": ("footprint", "package", "封装"),
    "reference": ("reference", "designator", "designators", "references", "refdes", "位号"),
    "physical_reference": ("physical_reference", "physical designator", "物理位号"),
    "quantity": ("quantity", "qty", "单板数量", "数量"),
    "assembled": ("assembled", "fitted", "装配", "是否装配", "是否贴装"),
    "dnp": ("dnp", "dnf", "do not populate", "不装配", "不贴装"),
    "in_bom": ("add into bom", "加入bom", "加入 bom", "include in bom"),
}


def clean(value: str) -> str:
    return unicodedata.normalize("NFKC", value).strip()


def parse_source(data: Import) -> list[dict]:
    if data.rows is not None:
        return [
            {"line": i, "raw": r.model_dump(exclude_unset=True), **r.model_dump()}
            for i, r in enumerate(data.rows, 1)
        ]
    reader = csv.reader(io.StringIO(data.csv_text.lstrip("\ufeff"), newline=""), strict=True)
    try:
        titles = next(reader, [])
        if not titles or len(titles) != len(set(titles)):
            raise HTTPException(422, "CSV needs unique column names")
        selected = {}
        if data.columns.keys() - HEADERS.keys():
            raise HTTPException(422, "unknown BOM column mapping")
        for field, aliases in HEADERS.items():
            if field in data.columns:
                title = data.columns[field]
                if title not in titles:
                    raise HTTPException(422, f"missing selected column: {title}")
                selected[field] = title
            else:
                matches = [t for t in titles if clean(t).lower() in aliases]
                if len(matches) > 1:
                    raise HTTPException(422, f"select a column for {field}")
                if matches:
                    selected[field] = matches[0]
        if not selected:
            raise HTTPException(422, "map BOM columns before importing")
        records = []
        for line, cells in enumerate(reader, 2):
            if not any(cell.strip() for cell in cells):
                continue
            if len(cells) != len(titles):
                raise HTTPException(422, f"wrong column count in CSV record {line}")
            raw = dict(zip(titles, cells))
            row = BomRow(**{field: raw[title] for field, title in selected.items()})
            unmapped = {k: v for k, v in raw.items() if k not in selected.values()}
            records.append({"line": line, "raw": raw, "unmapped": unmapped, **row.model_dump()})
            if len(records) > MAX_ROWS:
                raise HTTPException(422, "BOM exceeds the row limit")
        return records
    except csv.Error as exc:
        raise HTTPException(422, f"invalid CSV near line {reader.line_num}: {exc}") from exc


TRUE_VALUES = {"yes", "y", "true", "1", "是", "装配", "贴装", "fitted"}
FALSE_VALUES = {"no", "n", "false", "0", "否", "不装配", "不贴装", "dnp", "dnf"}


def flag(value, field: str) -> bool | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    token = clean(value).lower()
    if field == "dnp" and token in {"dnp", "dnf", "不装配", "不贴装"}:
        return True
    if token in TRUE_VALUES:
        return True
    if token in FALSE_VALUES:
        return False
    raise ValueError(f"无法识别 {field} 装配标记")


def assembly_state(row: dict, filtered: bool) -> bool:
    if row["exclude"] or flag(row["in_bom"], "in_bom") is False:
        return False
    fitted = flag(row["assembled"], "assembled")
    dnp = flag(row["dnp"], "dnp")
    if fitted is not None and dnp is not None and fitted == dnp:
        raise ValueError("装配与 DNP 标记冲突")
    if fitted is not None:
        return fitted
    if dnp is not None:
        return not dnp
    if filtered:
        return True
    raise ValueError("请确认本行装配状态")


def references(value: RefList) -> list[str]:
    if not value:
        return []
    fields = [value] if isinstance(value, str) else value
    tokens = [r.upper() for field in fields for r in re.split(r"[\s,;、]+", clean(field)) if r]
    if any("?" in ref or re.search(r"\d\s*(?:[-~]|\.\.)\s*[A-Z]*\d", ref) for ref in tokens):
        raise ValueError("请将范围或未定的位号映射到物理位置")
    return tokens


def physical_refs(row: dict) -> tuple[set[str], int]:
    refs = references(row["reference"])
    physical = references(row["physical_reference"])
    if physical:
        return set(physical), len(set(refs)) or len(set(physical))
    # EasyEDA's dotted subpart labels share a physical package. An explicit
    # physical_reference handles other editor-specific naming conventions.
    return {re.sub(r"^([A-Z]+\d+)\.(?:\d+|[A-Z]+)$", r"\1", ref) for ref in refs}, len(set(refs))


def analyze(rows: list[dict], filtered: bool) -> tuple[dict, list]:
    totals = defaultdict(int)
    issues = []
    locations = defaultdict(list)
    for row in rows:
        try:
            fitted = assembly_state(row, filtered)
            if row["exclude"]:
                continue
            refs, ref_count = physical_refs(row)
            if not fitted:
                for ref in refs:
                    locations[ref].append((row["line"], None))
                continue
            try:
                sku = normalize_sku(clean(row["sku"] or ""))
            except HTTPException as exc:
                raise ValueError("缺少有效的立创 C 编号") from exc
            value = row["quantity"]
            if value in ("", None) and refs:
                count = len(refs)
            else:
                digits = str(value).strip()
                if not re.fullmatch(r"[0-9]{1,10}", digits) or not 0 < int(digits) <= 2_147_483_647:
                    raise ValueError("请提供有效的单板正整数数量")
                count = int(digits)
            if refs:
                if count not in (ref_count, len(refs)):
                    raise ValueError("单板数量与位号数不一致")
                for ref in refs:
                    locations[ref].append((row["line"], sku))
            else:
                totals[sku] += count
        except ValueError as exc:
            issues.append({"line": row["line"], "message": str(exc)})
    for ref, occupants in sorted(locations.items()):
        skus = {sku for _, sku in occupants}
        if len(skus) > 1:
            issues.extend(
                {"line": line, "message": f"位号 {ref} 的物料或装配状态冲突"} for line, _ in occupants
            )
        elif (sku := next(iter(skus))) is not None:
            totals[sku] += 1
    return dict(sorted(totals.items())), sorted(issues, key=lambda issue: issue["line"])


def snapshot_data(obj: Snapshot, detail: bool = True) -> dict:
    result = {
        "id": obj.id,
        "version_id": obj.version_id,
        "scope": obj.scope,
        "variant": obj.variant,
        "editor_project": obj.editor_project,
        "assembly_filtered": obj.assembly_filtered,
        "parent_id": obj.parent_id,
        "issues": obj.issues,
        "parts": [{"sku": sku, "quantity": count} for sku, count in sorted(obj.parts.items())],
    }
    if detail:
        result["rows"] = obj.rows
    return result


def save_snapshot(db, version, scope, variant, editor_project, filtered, rows, parent=None):
    # Version row is locked by the caller, serializing same-content creation
    # even when two clients submit different idempotency keys.
    if not rows:
        raise HTTPException(422, "BOM is empty")
    parts, issues = analyze(rows, filtered)

    def canonical(row):
        values = {key: value for key, value in row.items() if key not in ("line", "raw")}
        values.setdefault("unmapped", {})
        values["sku"] = clean(values["sku"] or "").upper()
        if values["quantity"] is not None:
            values["quantity"] = str(values["quantity"]).strip()
        for field in ("reference", "physical_reference"):
            raw = values[field] or []
            values[field] = sorted(
                token.upper()
                for s in ([raw] if isinstance(raw, str) else raw)
                for token in re.split(r"[\s,;、]+", clean(s))
                if token
            )
        return json.dumps(values, sort_keys=True, ensure_ascii=False)

    identity = [scope, variant, editor_project, filtered, sorted(canonical(r) for r in rows)]
    digest = hashlib.sha256(json.dumps(identity, ensure_ascii=False).encode()).hexdigest()
    obj = db.scalar(select(Snapshot).where(Snapshot.version_id == version.id, Snapshot.digest == digest))
    if obj is None:
        obj = Snapshot(
            version_id=version.id,
            digest=digest,
            scope=scope,
            variant=variant,
            editor_project=editor_project,
            assembly_filtered=filtered,
            parent_id=parent,
            rows=rows,
            parts=parts,
            issues=issues,
        )
        db.add(obj)
        db.flush()
    return snapshot_data(obj)


@router.post("/api/projects/{project_id}/versions/{version_id}/bom-snapshots", response_model=SnapshotView)
@router.post(
    "/api/eda/projects/{project_id}/versions/{version_id}/bom-snapshots", response_model=SnapshotView
)
def import_bom(project_id: int, version_id: int, data: Import, db: DB, actor: Actor, key: IdemKey):
    def action():
        version = require_row(db, ProjectVersion, version_id, lock=True)
        if version.project_id != project_id:
            raise HTTPException(404, "version not in project")
        project = require_row(db, Project, project_id)
        if data.editor_project and project.eda_project and data.editor_project != project.eda_project:
            raise HTTPException(409, "editor project does not match the selected project binding")
        return save_snapshot(
            db,
            version,
            data.scope,
            data.variant,
            data.editor_project,
            data.assembly_filtered,
            parse_source(data),
        )

    return mutate(db, key, f"bom.import:{project_id}:{version_id}", data.model_dump(), action)


@router.get(
    "/api/projects/{project_id}/versions/{version_id}/bom-snapshots", response_model=list[SnapshotSummary]
)
def list_boms(project_id: int, version_id: int, db: DB):
    if require_row(db, ProjectVersion, version_id).project_id != project_id:
        raise HTTPException(404, "version not in project")
    query = select(Snapshot).where(Snapshot.version_id == version_id).order_by(Snapshot.id.desc())
    return [snapshot_data(s, False) for s in db.scalars(query)]


@router.get("/api/bom-snapshots/{snapshot_id}", response_model=SnapshotView)
def get_bom(snapshot_id: int, db: DB):
    return snapshot_data(require_row(db, Snapshot, snapshot_id))


@router.post("/api/bom-snapshots/{snapshot_id}/resolve", response_model=SnapshotView)
def resolve_bom(snapshot_id: int, data: Resolve, db: DB, actor: Actor, key: IdemKey):
    def action():
        original = require_row(db, Snapshot, snapshot_id)
        version = require_row(db, ProjectVersion, original.version_id, lock=True)
        rows = {r["line"]: dict(r) for r in original.rows}
        seen = set()
        for edit in data.edits:
            if edit.line not in rows or edit.line in seen:
                raise HTTPException(422, "unknown or duplicated line in edit")
            seen.add(edit.line)
            changes = edit.model_dump(exclude_unset=True, exclude={"line"})
            if not changes:
                raise HTTPException(422, "empty row edit")
            rows[edit.line].update(changes)
        return save_snapshot(
            db,
            version,
            original.scope,
            original.variant,
            original.editor_project,
            original.assembly_filtered,
            list(rows.values()),
            original.id,
        )

    return mutate(db, key, f"bom.resolve:{snapshot_id}", data.model_dump(exclude_unset=True), action)


@router.get("/api/bom-snapshots/{snapshot_id}/compare", response_model=SnapshotDifference)
def compare_boms(snapshot_id: int, other_id: int, db: DB):
    before = require_row(db, Snapshot, snapshot_id)
    after = require_row(db, Snapshot, other_id)
    if (
        require_row(db, ProjectVersion, before.version_id).project_id
        != require_row(db, ProjectVersion, after.version_id).project_id
    ):
        raise HTTPException(422, "snapshots belong to different projects")
    return {
        "before_id": before.id,
        "after_id": after.id,
        "changes": [
            {"sku": sku, "before": before.parts.get(sku, 0), "after": after.parts.get(sku, 0)}
            for sku in sorted(before.parts.keys() | after.parts.keys())
            if before.parts.get(sku) != after.parts.get(sku)
        ],
        "before_issues": before.issues,
        "after_issues": after.issues,
    }


def plan_quantities(snapshot: Snapshot, sets: int) -> dict[str, int]:
    counts = {sku: per_board * sets for sku, per_board in snapshot.parts.items()}
    if any(count > MAX_PLAN for count in counts.values()):
        raise HTTPException(422, "quantity exceeds the supported inventory range")
    return counts


def planned_quantities(db: Session, batch: Batch) -> dict[str, int]:
    return plan_quantities(require_row(db, Snapshot, batch.snapshot_id), batch.sets)


def batch_data(batch: Batch) -> dict:
    return {
        "id": batch.id,
        "version_id": batch.version_id,
        "snapshot_id": batch.snapshot_id,
        "name": batch.name,
        "sets": batch.sets,
        "status": batch.status,
    }


def validate_snapshot(db, version_id: int, snapshot_id: int, sets: int) -> Snapshot:
    snapshot = require_row(db, Snapshot, snapshot_id)
    if snapshot.version_id != version_id:
        raise HTTPException(422, "snapshot belongs to a different project version")
    if snapshot.issues:
        raise HTTPException(409, {"message": "resolve BOM rows first", "issues": snapshot.issues})
    plan_quantities(snapshot, sets)
    return snapshot


@router.post("/api/batches", status_code=201, response_model=BatchView)
def create_batch(data: CreateBatch, db: DB, key: IdemKey):
    def action():
        validate_snapshot(db, data.version_id, data.snapshot_id, data.sets)
        batch = Batch(**data.model_dump(), status="open")
        db.add(batch)
        db.flush()
        return batch_data(batch)

    return mutate(db, key, "batch.create", data, action)


@router.get("/api/batches", response_model=list[BatchView])
def list_batches(
    db: DB, version_id: int | None = None, status: Literal["open", "closed", "cancelled"] | None = None
):
    query = select(Batch).order_by(Batch.id.desc())
    if version_id is not None:
        query = query.where(Batch.version_id == version_id)
    if status:
        query = query.where(Batch.status == status)
    return [batch_data(batch) for batch in db.scalars(query)]


@router.get("/api/batches/{batch_id}", response_model=BatchView)
def get_batch(batch_id: int, db: DB):
    return batch_data(require_row(db, Batch, batch_id))


@router.get("/api/eda/projects/{project_id}/versions/{version_id}/batches", response_model=list[BatchView])
def open_editor_batches(project_id: int, version_id: int, db: DB):
    if require_row(db, ProjectVersion, version_id).project_id != project_id:
        raise HTTPException(404, "version not in project")
    return list_batches(db, version_id, "open")


@router.patch("/api/batches/{batch_id}", response_model=BatchView)
def change_batch(batch_id: int, data: ChangeBatch, db: DB, key: IdemKey):
    def action():
        batch = require_row(db, Batch, batch_id, lock=True)
        if batch.status != "open":
            raise HTTPException(409, "batch has ended")
        if data.status:
            if data.model_fields_set != {"status"}:
                raise HTTPException(422, "end the batch in a separate operation")
            set_batch_reservations(db, batch.id, {})
            batch.status = data.status
            return batch_data(batch)

        sets = data.sets if data.sets is not None else batch.sets
        snapshot_id = data.snapshot_id if data.snapshot_id is not None else batch.snapshot_id
        plan_changed = (sets, snapshot_id) != (batch.sets, batch.snapshot_id)
        if plan_changed:
            issue = select(Movement.id).where(Movement.batch_id == batch.id, Movement.kind == "issue")
            if db.scalar(issue.limit(1)) is not None:
                raise HTTPException(409, "batch plan is locked after its first issue")
        if plan_changed or data.reservations is not None:
            snapshot = validate_snapshot(db, batch.version_id, snapshot_id, sets)
            counts = plan_quantities(snapshot, sets)
            stock = batch_stock(db, batch.id, counts)
            max_by_id = {
                stock[sku]["part_id"]: max(0, count - stock[sku]["net_used"])
                for sku, count in counts.items()
                if stock[sku]["part_id"] is not None
            }
            targets = data.reservations
            if targets is None:
                targets = dict(
                    db.execute(
                        select(Reservation.part_id, Reservation.quantity).where(
                            Reservation.batch_id == batch.id
                        )
                    ).all()
                )
            if any(quantity > max_by_id.get(part_id, 0) for part_id, quantity in targets.items()):
                raise HTTPException(409, "confirm reservations within the revised batch demand")
            set_batch_reservations(db, batch.id, targets)
            batch.snapshot_id = snapshot_id
            batch.sets = sets
        if data.name is not None:
            batch.name = data.name
        return batch_data(batch)

    return mutate(db, key, f"batch.change:{batch_id}", data.model_dump(exclude_unset=True), action)


def material_preview(db: Session, request: Preview) -> dict:
    if request.batch_id is not None:
        batch = require_row(db, Batch, request.batch_id)
        if batch.status != "open":
            raise HTTPException(409, "batch has ended")
        snapshot = require_row(db, Snapshot, batch.snapshot_id)
        sets = batch.sets
    else:
        snapshot = require_row(db, Snapshot, request.snapshot_id)
        sets = request.sets
    counts = plan_quantities(snapshot, sets)
    stock = batch_stock(db, request.batch_id, counts)
    outstanding = outstanding_by_sku(db, counts)
    rows = []
    for sku, planned in sorted(counts.items()):
        balance = stock[sku]
        remaining = max(0, planned - balance["net_used"])
        shortage = max(0, remaining - balance["reserved"] - balance["available"])
        rows.append(
            {
                "sku": sku,
                "per_board": snapshot.parts[sku],
                "planned": planned,
                "remaining": remaining,
                "shortage": shortage,
                "outstanding": outstanding.get(sku, 0),
                **balance,
            }
        )
    return {
        "snapshot_id": snapshot.id,
        "version_id": snapshot.version_id,
        "batch_id": request.batch_id,
        "sets": sets,
        "issues": snapshot.issues,
        "rows": rows,
        "calculated_at": datetime.now(UTC).isoformat(),
    }


@router.post("/api/material-plans/preview", response_model=PlanView)
@router.post("/api/eda/material-plans/preview", response_model=PlanView)
def preview(data: Preview, db: DB):
    return material_preview(db, data)


@router.get(
    "/api/batches/{batch_id}/purchase.csv",
    response_class=Response,
    responses={200: {"content": {"text/csv": {}}}},
)
def purchase_csv(batch_id: int, db: DB):
    plan = material_preview(db, Preview(batch_id=batch_id))
    if plan["issues"]:
        raise HTTPException(409, {"message": "resolve BOM rows first", "issues": plan["issues"]})
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(["立创商品编号", "需购数量"])
    writer.writerows((row["sku"], row["shortage"]) for row in plan["rows"] if row["shortage"])
    return Response(
        stream.getvalue().encode("utf-8-sig"),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="batch-{batch_id}-purchase.csv"'},
    )
