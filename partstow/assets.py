"""Project-owned PCB and stencil SKUs and their lot-level asset ledger."""

from datetime import date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Integer,
    String,
    UniqueConstraint,
    select,
)
from sqlalchemy.orm import Mapped, Session, mapped_column

from .bom import Batch
from .core import DB, Actor, Base, IdemKey, mutate, require_row, utcnow
from .projects import Project, ProjectVersion

router = APIRouter(prefix="/api", tags=["Project assets"])
AssetKind = Literal["pcb", "stencil"]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Quantity = Annotated[int, Field(strict=True, gt=0, le=2_147_483_647)]
Sku = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class ProjectAsset(Base):
    __tablename__ = "project_assets"
    __table_args__ = (
        UniqueConstraint("project_id", "sku", name="uq_asset_project_sku"),
        CheckConstraint("kind IN ('pcb', 'stencil')", name="ck_asset_kind"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id"), index=True)
    purchase_version_id: Mapped[int] = mapped_column(ForeignKey("project_versions.id"), index=True)
    sku: Mapped[str] = mapped_column(String(80))
    kind: Mapped[str] = mapped_column(String(16))
    name: Mapped[str] = mapped_column(String(160))
    specification: Mapped[str] = mapped_column(String(500))
    location: Mapped[str] = mapped_column(String(160))


class StencilVersion(Base):
    __tablename__ = "stencil_versions"

    asset_id: Mapped[int] = mapped_column(ForeignKey("project_assets.id"), primary_key=True)
    version_id: Mapped[int] = mapped_column(ForeignKey("project_versions.id"), primary_key=True)


class AssetReceipt(Base):
    __tablename__ = "asset_receipts"
    __table_args__ = (
        CheckConstraint(
            "quantity > 0 AND remaining >= 0 AND remaining <= quantity", name="ck_asset_lot_quantity"
        ),
        CheckConstraint("paid_minor >= 0", name="ck_asset_receipt_paid"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    asset_id: Mapped[int] = mapped_column(ForeignKey("project_assets.id"), index=True)
    supplier: Mapped[str] = mapped_column(String(160))
    order_ref: Mapped[str] = mapped_column(String(160))
    received_on: Mapped[date] = mapped_column(Date)
    quantity: Mapped[int] = mapped_column(Integer)
    remaining: Mapped[int] = mapped_column(Integer)
    paid_minor: Mapped[int] = mapped_column(BigInteger)
    currency: Mapped[str] = mapped_column(String(3))
    actor: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class AssetMovement(Base):
    __tablename__ = "asset_movements"
    __table_args__ = (CheckConstraint("quantity > 0", name="ck_asset_movement_quantity"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    receipt_id: Mapped[int] = mapped_column(ForeignKey("asset_receipts.id"), index=True)
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("batches.id"), index=True)
    kind: Mapped[str] = mapped_column(String(16))  # pcb_issue, stencil_use, scrap
    quantity: Mapped[int] = mapped_column(Integer)
    reason: Mapped[str] = mapped_column(String(255))
    actor: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class CreateAsset(BaseModel):
    sku: Sku
    kind: AssetKind
    name: Label
    specification: str = Field(default="", max_length=500)
    location: str = Field(default="", max_length=160)

    @field_validator("sku", mode="before")
    @classmethod
    def normalize_sku(cls, value):
        return value.upper() if isinstance(value, str) else value


class StencilScope(BaseModel):
    version_ids: list[Annotated[int, Field(gt=0)]] = Field(min_length=1)


class ReceiveAsset(BaseModel):
    quantity: Quantity
    paid_minor: int = Field(
        strict=True, ge=0, le=2**63 - 1, description="Actual total in currency minor units (5000 = CNY 50.00)"
    )
    currency: str = Field(default="CNY", pattern=r"^[A-Z]{3}$")
    supplier: Label
    order_ref: str = Field(default="", max_length=160)
    received_on: date | None = None


class UseAsset(BaseModel):
    batch_id: int = Field(gt=0)
    quantity: Quantity = Field(description="PCB pieces issued or number of stencil uses")
    receipt_id: int | None = Field(default=None, gt=0, description="Optional specific purchase lot")


class ScrapAsset(BaseModel):
    quantity: Quantity
    receipt_id: int | None = Field(default=None, gt=0)
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]


class ReceiptInfo(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    asset_id: int
    supplier: str
    order_ref: str
    received_on: date
    quantity: int
    remaining: int
    paid_minor: int
    currency: str
    actor: str
    created_at: datetime


class MovementInfo(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    receipt_id: int
    batch_id: int | None
    kind: Literal["pcb_issue", "stencil_use", "scrap"]
    quantity: int
    reason: str
    actor: str
    created_at: datetime


class AssetInfo(BaseModel):
    id: int
    project_id: int
    purchase_version_id: int
    sku: str
    kind: AssetKind
    name: str
    specification: str
    location: str
    unit: Literal["片", "张"]
    on_hand: int
    spend_minor_by_currency: dict[str, int]


class AssetDetails(AssetInfo):
    receipts: list[ReceiptInfo]
    movements: list[MovementInfo]
    applicable_version_ids: list[int]


class UsageEntry(MovementInfo):
    asset_id: int
    sku: str
    version_id: int


class AssetReport(BaseModel):
    purchased_assets: list[AssetInfo]
    spend_minor_by_currency: dict[str, int]
    applicable_stencils: list[AssetInfo]
    usage: list[UsageEntry]


class MovementResult(BaseModel):
    asset_id: int
    movement_ids: list[int]
    on_hand: int


def _version(db: Session, project_id: int, version_id: int) -> ProjectVersion:
    version = require_row(db, ProjectVersion, version_id)
    if version.project_id != project_id:
        raise HTTPException(404, "Version does not belong to this project")
    return version


def _asset_data(asset: ProjectAsset, lots: list[AssetReceipt]) -> dict:
    spend: dict[str, int] = {}
    for lot in lots:
        spend[lot.currency] = spend.get(lot.currency, 0) + lot.paid_minor
    return {
        "id": asset.id,
        "project_id": asset.project_id,
        "purchase_version_id": asset.purchase_version_id,
        "sku": asset.sku,
        "kind": asset.kind,
        "name": asset.name,
        "specification": asset.specification,
        "location": asset.location,
        "unit": "片" if asset.kind == "pcb" else "张",
        "on_hand": sum(lot.remaining for lot in lots),
        "spend_minor_by_currency": spend,
    }


@router.post("/projects/{project_id}/versions/{version_id}/assets", response_model=AssetInfo)
def create_asset(project_id: int, version_id: int, body: CreateAsset, db: DB, key: IdemKey):
    def create():
        # Serialize competing SKU registrations within the project.
        require_row(db, Project, project_id, lock=True)
        _version(db, project_id, version_id)
        duplicate = db.scalar(
            select(ProjectAsset.id).where(ProjectAsset.project_id == project_id, ProjectAsset.sku == body.sku)
        )
        if duplicate is not None:
            raise HTTPException(409, "Asset SKU already exists in this project")
        asset = ProjectAsset(project_id=project_id, purchase_version_id=version_id, **body.model_dump())
        db.add(asset)
        db.flush()
        if asset.kind == "stencil":
            db.add(StencilVersion(asset_id=asset.id, version_id=version_id))
        return _asset_data(asset, [])

    return mutate(db, key, f"assets.create:{project_id}:{version_id}", body.model_dump(), create)


@router.put("/assets/{asset_id}/applicable-versions", response_model=StencilScope)
def set_stencil_versions(asset_id: int, body: StencilScope, db: DB, key: IdemKey):
    def update():
        asset = require_row(db, ProjectAsset, asset_id, lock=True)
        if asset.kind != "stencil":
            raise HTTPException(409, "Only a stencil can be shared across versions")
        requested = set(body.version_ids)
        for version_id in sorted(requested):
            _version(db, asset.project_id, version_id)
        current = db.scalars(select(StencilVersion).where(StencilVersion.asset_id == asset.id)).all()
        existing = {row.version_id for row in current}
        for row in current:
            if row.version_id not in requested:
                db.delete(row)
        for version_id in requested - existing:
            db.add(StencilVersion(asset_id=asset_id, version_id=version_id))
        return {"version_ids": sorted(requested)}

    return mutate(db, key, f"assets.compatibility:{asset_id}", body.model_dump(), update)


@router.post("/assets/{asset_id}/receipts", response_model=ReceiptInfo)
def receive_asset(asset_id: int, body: ReceiveAsset, db: DB, actor: Actor, key: IdemKey):
    def receive():
        require_row(db, ProjectAsset, asset_id, lock=True)
        receipt = AssetReceipt(
            asset_id=asset_id,
            actor=actor,
            remaining=body.quantity,
            received_on=body.received_on or utcnow().date(),
            **body.model_dump(exclude={"received_on"}),
        )
        db.add(receipt)
        db.flush()
        return ReceiptInfo.model_validate(receipt).model_dump(mode="json")

    return mutate(db, key, f"assets.receive:{asset_id}", body.model_dump(mode="json"), receive)


def _record_usage(
    db: Session,
    asset: ProjectAsset,
    quantity: int,
    receipt_id: int | None,
    kind: str,
    actor: str,
    batch_id: int | None,
    reason: str,
) -> dict:
    lots = db.scalars(
        select(AssetReceipt)
        .where(AssetReceipt.asset_id == asset.id)
        .order_by(AssetReceipt.received_on, AssetReceipt.id)
    ).all()
    selected = lots if receipt_id is None else [lot for lot in lots if lot.id == receipt_id]
    if receipt_id is not None and not selected:
        raise HTTPException(404, "Receipt does not belong to this asset")
    reusable = kind == "stencil_use"
    available = sum(lot.remaining for lot in selected)
    if available < (1 if reusable else quantity):
        raise HTTPException(409, "Insufficient physical stock in the selected lots")

    events = []
    remaining = quantity
    for lot in selected:
        if lot.remaining == 0:
            continue
        allocated = remaining if reusable else min(remaining, lot.remaining)
        if not reusable:
            lot.remaining -= allocated
        event = AssetMovement(
            receipt_id=lot.id, batch_id=batch_id, kind=kind, quantity=allocated, actor=actor, reason=reason
        )
        db.add(event)
        events.append(event)
        remaining -= allocated
        if remaining == 0:
            break
    db.flush()
    return {
        "asset_id": asset.id,
        "movement_ids": [event.id for event in events],
        "on_hand": sum(lot.remaining for lot in lots),
    }


@router.post("/assets/{asset_id}/uses", response_model=MovementResult)
def use_asset(asset_id: int, body: UseAsset, db: DB, actor: Actor, key: IdemKey):
    def use():
        batch = require_row(db, Batch, body.batch_id, lock=True)
        if batch.status != "open":
            raise HTTPException(409, "Batch is closed")
        asset = require_row(db, ProjectAsset, asset_id, lock=True)
        version = require_row(db, ProjectVersion, batch.version_id)
        if version.project_id != asset.project_id:
            raise HTTPException(409, "Asset and batch belong to different projects")
        if asset.kind == "pcb":
            if batch.version_id != asset.purchase_version_id:
                raise HTTPException(409, "PCB belongs to a different project version")
            kind = "pcb_issue"
        else:
            if db.get(StencilVersion, (asset_id, version.id)) is None:
                raise HTTPException(409, "Stencil is not approved for this version")
            kind = "stencil_use"
        return _record_usage(db, asset, body.quantity, body.receipt_id, kind, actor, batch.id, "")

    return mutate(db, key, f"assets.use:{asset_id}", body.model_dump(), use)


@router.post("/assets/{asset_id}/scraps", response_model=MovementResult)
def scrap_asset(asset_id: int, body: ScrapAsset, db: DB, actor: Actor, key: IdemKey):
    def scrap():
        asset = require_row(db, ProjectAsset, asset_id, lock=True)
        return _record_usage(db, asset, body.quantity, body.receipt_id, "scrap", actor, None, body.reason)

    return mutate(db, key, f"assets.scrap:{asset_id}", body.model_dump(), scrap)


@router.get("/assets/{asset_id}", response_model=AssetDetails)
def get_asset(asset_id: int, db: DB):
    asset = require_row(db, ProjectAsset, asset_id)
    receipts = db.scalars(
        select(AssetReceipt)
        .where(AssetReceipt.asset_id == asset_id)
        .order_by(AssetReceipt.received_on, AssetReceipt.id)
    ).all()
    movements = db.scalars(
        select(AssetMovement)
        .join(AssetReceipt)
        .where(AssetReceipt.asset_id == asset_id)
        .order_by(AssetMovement.id)
    ).all()
    versions = db.scalars(
        select(StencilVersion.version_id)
        .where(StencilVersion.asset_id == asset_id)
        .order_by(StencilVersion.version_id)
    ).all()
    return {
        **_asset_data(asset, receipts),
        "receipts": receipts,
        "movements": movements,
        "applicable_version_ids": versions if asset.kind == "stencil" else [asset.purchase_version_id],
    }


def _report(db: Session, project_id: int, version_id: int | None) -> dict:
    eligible_stencils = set()
    asset_query = select(ProjectAsset).where(ProjectAsset.project_id == project_id)
    if version_id is not None:
        eligible_stencils = set(
            db.scalars(select(StencilVersion.asset_id).where(StencilVersion.version_id == version_id))
        )
        asset_query = asset_query.where(
            (ProjectAsset.purchase_version_id == version_id) | ProjectAsset.id.in_(eligible_stencils)
        )
    assets = db.scalars(asset_query.order_by(ProjectAsset.sku)).all()
    lots_by_asset: dict[int, list[AssetReceipt]] = {asset.id: [] for asset in assets}
    if assets:
        for lot in db.scalars(select(AssetReceipt).where(AssetReceipt.asset_id.in_(lots_by_asset))):
            lots_by_asset[lot.asset_id].append(lot)

    purchased = []
    applicable = []
    spend: dict[str, int] = {}
    for asset in assets:
        info = _asset_data(asset, lots_by_asset[asset.id])
        if asset.id in eligible_stencils:
            applicable.append(info)
        if version_id is None or asset.purchase_version_id == version_id:
            purchased.append(info)
            for currency, amount in info["spend_minor_by_currency"].items():
                spend[currency] = spend.get(currency, 0) + amount

    query = (
        select(AssetMovement, ProjectAsset.id, ProjectAsset.sku, Batch.version_id)
        .select_from(AssetMovement)
        .join(AssetReceipt)
        .join(ProjectAsset)
        .join(Batch, Batch.id == AssetMovement.batch_id)
        .where(ProjectAsset.project_id == project_id)
        .order_by(AssetMovement.id)
    )
    if version_id is not None:
        query = query.where(Batch.version_id == version_id)
    usage = [
        {
            **MovementInfo.model_validate(event).model_dump(),
            "asset_id": asset_id,
            "sku": sku,
            "version_id": used_version_id,
        }
        for event, asset_id, sku, used_version_id in db.execute(query)
    ]
    return {
        "purchased_assets": purchased,
        "applicable_stencils": applicable,
        "spend_minor_by_currency": spend,
        "usage": usage,
    }


@router.get("/projects/{project_id}/versions/{version_id}/assets", response_model=AssetReport)
def version_assets(project_id: int, version_id: int, db: DB):
    _version(db, project_id, version_id)
    return _report(db, project_id, version_id)


@router.get("/projects/{project_id}/assets", response_model=AssetReport)
def project_assets(project_id: int, db: DB):
    require_row(db, Project, project_id)
    return _report(db, project_id, None)
