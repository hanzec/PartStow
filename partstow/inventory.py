"""Inventory balances, immutable movements and batch material accounting."""

import re
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal, InvalidOperation, localcontext
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    String,
    exists,
    or_,
    select,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Mapped, Session, mapped_column

from .core import DB, Actor, Base, IdemKey, mutate, require_row, utcnow

router = APIRouter(prefix="/api", tags=["inventory"])
MAX_INT = 2**63 - 1
SCALE = 1_000_000
PositiveQty = Annotated[int, Field(strict=True, gt=0, le=MAX_INT)]
Count = Annotated[int, Field(strict=True, ge=0, le=MAX_INT)]
MoneyInput = Annotated[str, Field(min_length=1, max_length=48)]


class Part(Base):
    __tablename__ = "parts"
    __table_args__ = (
        CheckConstraint("quantity >= 0 AND reserved >= 0 AND reserved <= quantity", name="ck_part_quantity"),
        CheckConstraint("amount_micro >= 0 AND (quantity > 0 OR amount_micro = 0)", name="ck_part_amount"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    sku: Mapped[str] = mapped_column(String(40), unique=True)
    name: Mapped[str] = mapped_column(String(180), default="")
    model: Mapped[str] = mapped_column(String(180), default="")
    package: Mapped[str] = mapped_column(String(120), default="")
    location: Mapped[str] = mapped_column(String(180), default="")
    quantity: Mapped[int] = mapped_column(BigInteger, default=0)
    reserved: Mapped[int] = mapped_column(BigInteger, default=0)
    amount_micro: Mapped[int] = mapped_column(BigInteger, default=0)
    latest_price_micro: Mapped[int | None] = mapped_column(BigInteger)


class Movement(Base):
    __tablename__ = "movements"

    id: Mapped[int] = mapped_column(primary_key=True)
    part_id: Mapped[int] = mapped_column(ForeignKey("parts.id"), index=True)
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("batches.id"), index=True)
    original_id: Mapped[int | None] = mapped_column(ForeignKey("movements.id"), index=True)
    kind: Mapped[str] = mapped_column(String(24))
    quantity: Mapped[int] = mapped_column(BigInteger)
    amount_micro: Mapped[int] = mapped_column(BigInteger)
    unit_price_micro: Mapped[int | None] = mapped_column(BigInteger)
    balance_quantity: Mapped[int] = mapped_column(BigInteger)
    balance_micro: Mapped[int] = mapped_column(BigInteger)
    source: Mapped[str] = mapped_column(String(255), default="")
    supplier: Mapped[str] = mapped_column(String(180), default="")
    actor: Mapped[str] = mapped_column(String(255))
    occurred_on: Mapped[date] = mapped_column(Date, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Reservation(Base):
    __tablename__ = "reservations"
    __table_args__ = (CheckConstraint("quantity > 0", name="ck_reservation_positive"),)

    batch_id: Mapped[int] = mapped_column(ForeignKey("batches.id"), primary_key=True)
    part_id: Mapped[int] = mapped_column(ForeignKey("parts.id"), primary_key=True)
    quantity: Mapped[int] = mapped_column(BigInteger)


def normalize_sku(value: str) -> str:
    sku = value.strip().upper()
    if not re.fullmatch(r"C[0-9]{1,39}", sku):
        raise HTTPException(422, "立创商品编号应为 C 加数字。")
    return sku


def in_range(value: int, label: str) -> int:
    if not 0 <= value <= MAX_INT:
        raise HTTPException(422, f"{label}超出可记账范围。")
    return value


def to_micro(value: str | Decimal) -> int:
    """Parse a nonnegative CNY price without introducing binary floats."""
    try:
        amount = Decimal(value)
    except (ValueError, InvalidOperation):
        raise HTTPException(422, "金额格式错误。") from None
    if not amount.is_finite() or amount < 0 or amount.as_tuple().exponent < -6 or amount.adjusted() > 12:
        raise HTTPException(422, "金额须为非负人民币金额，最多六位小数。")
    with localcontext() as ctx:
        ctx.prec = 80
        return in_range(int(amount * SCALE), "金额")


def money(micro: int) -> str:
    whole, fraction = divmod(abs(micro), SCALE)
    sign = "-" if micro < 0 else ""
    return f"{sign}{whole}.{fraction:06d}"


def proportion(amount_micro: int, qty: int, total_qty: int) -> int:
    """Exact integer equivalent of ROUND_HALF_UP on positive quantities."""
    if amount_micro < 0 or qty < 0 or total_qty <= 0:
        raise ValueError("Invalid allocation")
    return (2 * amount_micro * qty + total_qty) // (2 * total_qty)


def receipt_value(quantity: int, unit_price: str | None, amount: str | None) -> tuple[int | None, int]:
    if (unit_price is None) == (amount is None):
        raise HTTPException(422, "请提供成交单价或实付金额其中一项，免费元件请填 0。")
    if unit_price is not None:
        price = to_micro(unit_price)
        return price, in_range(price * quantity, "入账金额")
    return None, to_micro(amount)


def serialize_part(part: Part) -> dict:
    return {
        "id": part.id,
        "sku": part.sku,
        "name": part.name,
        "model": part.model,
        "package": part.package,
        "location": part.location,
        "quantity": part.quantity,
        "reserved": part.reserved,
        "available": part.quantity - part.reserved,
        "amount": money(part.amount_micro),
        "latest_price": None if part.latest_price_micro is None else money(part.latest_price_micro),
        "average_cost": money(proportion(part.amount_micro, 1, part.quantity)) if part.quantity else None,
    }


def ensure_part(db: Session, sku: str, name: str = "", model: str = "", package: str = "") -> Part:
    sku = normalize_sku(sku)
    query = select(Part).where(Part.sku == sku).with_for_update().execution_options(populate_existing=True)
    part = db.scalar(query)
    if part:
        return part
    # Under READ COMMITTED a second transaction can create the same SKU after
    # the initial lookup. The savepoint preserves our enclosing receipt.
    try:
        with db.begin_nested():
            part = Part(sku=sku, name=name, model=model, package=package)
            db.add(part)
            db.flush()
    except IntegrityError:
        part = db.scalar(query)
        if part is None:
            raise
    return part


def record(
    db: Session,
    part: Part,
    kind: str,
    quantity: int,
    amount_micro: int,
    actor: str,
    *,
    price: int | None = None,
    source: str = "",
    supplier: str = "",
    occurred_on: date | None = None,
    batch_id: int | None = None,
    original_id: int | None = None,
) -> Movement:
    part.quantity = in_range(part.quantity + quantity, "库存数量")
    part.amount_micro = in_range(part.amount_micro + amount_micro, "库存金额")
    movement = Movement(
        part_id=part.id,
        kind=kind,
        quantity=quantity,
        amount_micro=amount_micro,
        unit_price_micro=price,
        actor=actor,
        source=source,
        supplier=supplier,
        batch_id=batch_id,
        original_id=original_id,
        occurred_on=occurred_on or utcnow().date(),
        balance_quantity=part.quantity,
        balance_micro=part.amount_micro,
    )
    db.add(movement)
    db.flush()
    return movement


def book_receipt(
    db: Session,
    part: Part,
    quantity: int,
    amount_micro: int,
    actor: str,
    *,
    source: str = "",
    supplier: str = "",
    unit_price_micro: int | None = None,
    received_on: date | None = None,
    kind: str = "receipt",
) -> Movement:
    """Post inside the caller's transaction after the part has been locked."""
    if quantity < 1 or kind not in {"receipt", "opening", "count_gain"}:
        raise HTTPException(422, "入库类型或数量无效。")
    in_range(amount_micro, "入账金额")
    price = (
        proportion(amount_micro, 1, quantity)
        if unit_price_micro is None
        else in_range(unit_price_micro, "单价")
    )
    received_on = received_on or utcnow().date()
    if kind == "receipt" and not db.scalar(
        select(
            exists().where(
                Movement.part_id == part.id, Movement.kind == "receipt", Movement.occurred_on > received_on
            )
        )
    ):
        part.latest_price_micro = price
    return record(
        db,
        part,
        kind,
        quantity,
        amount_micro,
        actor,
        price=price,
        source=source,
        supplier=supplier,
        occurred_on=received_on,
    )


def batch_stock(db: Session, batch_id: int | None, skus) -> dict:
    skus = set(skus)
    result = {sku: {"part_id": None, "available": 0, "reserved": 0, "net_used": 0} for sku in skus}
    # Chunk SKU lists to support SQLite builds with small bind-parameter limits.
    sku_list = sorted(skus)
    for start in range(0, len(sku_list), 500):
        parts = db.scalars(select(Part).where(Part.sku.in_(sku_list[start : start + 500]))).all()
        by_id = {part.id: part.sku for part in parts}
        for part in parts:
            result[part.sku].update(part_id=part.id, available=part.quantity - part.reserved)
        if not by_id or batch_id is None:
            continue
        reservations = select(Reservation).where(
            Reservation.batch_id == batch_id, Reservation.part_id.in_(by_id)
        )
        for reservation in db.scalars(reservations):
            result[by_id[reservation.part_id]]["reserved"] = reservation.quantity
        movements = select(Movement.part_id, Movement.quantity).where(
            Movement.part_id.in_(by_id), Movement.batch_id == batch_id, Movement.kind.in_(("issue", "return"))
        )
        for part_id, quantity in db.execute(movements):
            result[by_id[part_id]]["net_used"] -= quantity
    return result


def change_reservation(db: Session, part: Part, batch_id: int, target: int) -> None:
    row = db.get(Reservation, (batch_id, part.id))
    old = row.quantity if row else 0
    if target < 0 or target > part.quantity - part.reserved + old:
        raise HTTPException(409, f"{part.sku} 可用 {part.quantity - part.reserved} 颗，本批已预留 {old} 颗。")
    part.reserved += target - old
    if target and row:
        row.quantity = target
    elif target:
        db.add(Reservation(batch_id=batch_id, part_id=part.id, quantity=target))
    elif row:
        db.delete(row)


def lock_parts(db: Session, part_ids: set[int]) -> dict[int, Part]:
    # Receipt confirmation must order by C number because some SKUs have no
    # part id yet. Use the same ordering for *all* multi-SKU writes.
    ids = sorted(part_ids)
    catalog = []
    for start in range(0, len(ids), 500):
        catalog.extend(db.execute(select(Part.sku, Part.id).where(Part.id.in_(ids[start : start + 500]))))
    if len(catalog) != len(ids):
        raise HTTPException(404, "所选元件已不存在。")
    return {part_id: require_row(db, Part, part_id, lock=True) for _, part_id in sorted(catalog)}


def set_batch_reservations(db: Session, batch_id: int, targets: dict[int, int]) -> None:
    """Replace the batch's allocations. The caller holds the batch lock."""
    old_ids = db.scalars(select(Reservation.part_id).where(Reservation.batch_id == batch_id)).all()
    for part_id, part in lock_parts(db, set(old_ids) | set(targets)).items():
        change_reservation(db, part, batch_id, targets.get(part_id, 0))
    db.flush()


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class PartFields(Input):
    name: str = Field(default="", max_length=180)
    model: str = Field(default="", max_length=180)
    package: str = Field(default="", max_length=120)
    location: str = Field(default="", max_length=180)


class NewPart(PartFields):
    sku: str = Field(min_length=2, max_length=40)


class Receipt(Input):
    quantity: PositiveQty
    unit_price: MoneyInput | None = None
    amount: MoneyInput | None = None
    kind: Literal["receipt", "opening"] = "receipt"
    supplier: str = Field(default="", max_length=180)
    source: str = Field(default="", max_length=255)
    received_on: date | None = None


class PriceCorrection(Input):
    unit_price: MoneyInput | None = None
    amount: MoneyInput | None = None
    reason: str = Field(min_length=1, max_length=255)


class StockCount(Input):
    quantity: Count
    reason: str = Field(min_length=1, max_length=255)
    unit_price: MoneyInput | None = None


class BatchQuantity(Input):
    part_id: int = Field(gt=0)
    quantity: PositiveQty


class MultipleIssues(Input):
    items: list[BatchQuantity] = Field(min_length=1, max_length=2_000)


class ReturnQuantity(Input):
    movement_id: int = Field(gt=0)
    quantity: PositiveQty


class PartView(PartFields):
    id: int
    sku: str
    quantity: int
    reserved: int
    available: int
    amount: str
    latest_price: str | None
    average_cost: str | None


class InventorySummary(BaseModel):
    sku_count: int
    unavailable_sku_count: int
    quantity: int
    reserved: int
    available: int
    amount: str


class RecordId(BaseModel):
    id: int


class StockResult(RecordId):
    part: PartView


class ReservationResult(StockResult):
    batch_reserved: int


class MultiIssueResult(RecordId):
    items: list[StockResult]


class MovementView(RecordId):
    part_id: int
    kind: str
    quantity: int
    amount: str
    unit_price: str | None
    balance_quantity: int
    balance_amount: str
    supplier: str
    source: str
    actor: str
    occurred_on: date
    created_at: datetime
    original_id: int | None
    batch_id: int | None
    version_id: int | None
    project_id: int | None
    returnable_quantity: int
    effective_receipt_amount: str | None
    effective_receipt_price: str | None


class SkuUsage(BaseModel):
    sku: str
    part_id: int | None
    name: str
    planned: int
    issued: int
    returned: int
    net_used: int
    issued_cost: str
    returned_cost: str
    net_cost: str


class UsageReport(BaseModel):
    project_id: int
    version_id: int | None
    batch_id: int | None
    rows: list[SkuUsage]
    net_cost: str


@router.get("/inventory/summary", response_model=InventorySummary)
def inventory_summary(db: DB, actor: Actor):
    # A sum across individually valid signed 64-bit balances can exceed the
    # SQLite integer range. Stream a single consistent read into Python ints.
    sku_count = unavailable = physical = reserved = amount_micro = 0
    balances = select(Part.quantity, Part.reserved, Part.amount_micro).execution_options(yield_per=500)
    for quantity, allocated, value in db.execute(balances):
        sku_count += 1
        unavailable += int(quantity == allocated)
        physical += quantity
        reserved += allocated
        amount_micro += value
    return {
        "sku_count": sku_count,
        "unavailable_sku_count": unavailable,
        "quantity": physical,
        "reserved": reserved,
        "available": physical - reserved,
        "amount": money(amount_micro),
    }


@router.get("/parts", response_model=list[PartView])
def parts(db: DB, actor: Actor, q: str = "", unavailable: bool = False):
    query = select(Part).order_by(Part.sku)
    if q.strip():
        query = query.where(
            or_(
                *(
                    field.icontains(q.strip(), autoescape=True)
                    for field in (Part.sku, Part.name, Part.model, Part.package, Part.location)
                )
            )
        )
    if unavailable:
        query = query.where(Part.quantity == Part.reserved)
    return [serialize_part(part) for part in db.scalars(query)]


@router.get("/parts/{part_id}", response_model=PartView)
def part_detail(part_id: int, db: DB, actor: Actor):
    return serialize_part(require_row(db, Part, part_id))


@router.post("/parts", response_model=PartView, status_code=201)
def create_part(payload: NewPart, db: DB, actor: Actor, key: IdemKey):
    def create():
        data = payload.model_dump()
        data["sku"] = normalize_sku(data["sku"])
        try:
            with db.begin_nested():
                part = Part(**data)
                db.add(part)
                db.flush()
        except IntegrityError:
            raise HTTPException(409, "此商品编号已存在。") from None
        return serialize_part(part)

    return mutate(db, key, "part-create", payload.model_dump(), create)


@router.patch("/parts/{part_id}", response_model=PartView)
def edit_part(part_id: int, payload: PartFields, db: DB, actor: Actor, key: IdemKey):
    changes = payload.model_dump(exclude_unset=True)

    def edit():
        part = require_row(db, Part, part_id, lock=True)
        for field, value in changes.items():
            setattr(part, field, value)
        return serialize_part(part)

    return mutate(db, key, f"part-edit:{part_id}", changes, edit)


@router.delete("/parts/{part_id}", response_model=RecordId)
def delete_part(part_id: int, db: DB, actor: Actor, key: IdemKey):
    def delete():
        part = require_row(db, Part, part_id, lock=True)
        if part.reserved or db.scalar(select(exists().where(Movement.part_id == part.id))):
            raise HTTPException(409, "有预留或历史流水的元件须保留以供追溯。")
        try:
            with db.begin_nested():
                db.delete(part)
                db.flush()
        except IntegrityError:
            raise HTTPException(409, "元件仍关联业务记录。") from None
        return {"id": part_id}

    return mutate(db, key, f"part-delete:{part_id}", {}, delete)


@router.post("/parts/{part_id}/receive", response_model=StockResult)
def receive(part_id: int, payload: Receipt, db: DB, actor: Actor, key: IdemKey):
    def post():
        part = require_row(db, Part, part_id, lock=True)
        if payload.kind == "opening" and payload.unit_price is None:
            raise HTTPException(422, "期初登记须提供单价。")
        price, amount = receipt_value(payload.quantity, payload.unit_price, payload.amount)
        movement = book_receipt(
            db,
            part,
            payload.quantity,
            amount,
            actor,
            unit_price_micro=price,
            source=payload.source,
            supplier=payload.supplier,
            received_on=payload.received_on,
            kind=payload.kind,
        )
        return {"id": movement.id, "part": serialize_part(part)}

    return mutate(db, key, f"part-receive:{part_id}", payload.model_dump(mode="json"), post)


@router.post("/parts/{part_id}/movements/{movement_id}/correct-price", response_model=StockResult)
def correct_price(
    part_id: int, movement_id: int, payload: PriceCorrection, db: DB, actor: Actor, key: IdemKey
):
    from .orders import PurchaseReceipt

    def post():
        part = require_row(db, Part, part_id, lock=True)
        original = require_row(db, Movement, movement_id)
        if original.part_id != part_id:
            raise HTTPException(404, "该元件没有此流水。")
        if original.kind not in {"receipt", "opening"}:
            raise HTTPException(422, "请选择原始的手工收货或期初记录。")
        if db.scalar(select(exists().where(PurchaseReceipt.movement_id == original.id))):
            raise HTTPException(409, "该入库记录关联订单金额，不能单独调整库存价格。")
        if db.scalar(
            select(
                exists().where(
                    Movement.part_id == part_id,
                    Movement.id > original.id,
                    Movement.kind.in_(("issue", "count_loss")),
                )
            )
        ):
            raise HTTPException(409, "该记录之后已有领料或盘亏，更改原价会影响已记账出库成本。")
        if original.kind == "opening" and payload.unit_price is None:
            raise HTTPException(422, "期初调整须提供单价。")
        price, target_amount = receipt_value(original.quantity, payload.unit_price, payload.amount)
        effective_price = price if price is not None else proportion(target_amount, 1, original.quantity)
        adjustments = db.scalars(
            select(Movement.amount_micro).where(
                Movement.original_id == original.id, Movement.kind == "price_correction"
            )
        )
        delta = target_amount - original.amount_micro - sum(adjustments)
        if delta == 0:
            raise HTTPException(409, "该记录的有效金额已等于更正金额。")
        latest_receipt_id = db.scalar(
            select(Movement.id)
            .where(Movement.part_id == part_id, Movement.kind == "receipt")
            .order_by(Movement.occurred_on.desc(), Movement.id.desc())
            .limit(1)
        )
        if original.id == latest_receipt_id:
            part.latest_price_micro = effective_price
        correction = record(
            db,
            part,
            "price_correction",
            0,
            delta,
            actor,
            original_id=original.id,
            price=effective_price,
            source=payload.reason,
        )
        return {"id": correction.id, "part": serialize_part(part)}

    return mutate(db, key, f"part-correct-price:{part_id}:{movement_id}", payload.model_dump(), post)


@router.post("/parts/{part_id}/count", response_model=StockResult)
def count(part_id: int, payload: StockCount, db: DB, actor: Actor, key: IdemKey):
    from .bom import Batch
    from .projects import ProjectVersion

    def post():
        part = require_row(db, Part, part_id, lock=True)
        if payload.quantity < part.reserved:
            affected = (
                select(
                    Reservation.batch_id, Reservation.quantity, Batch.version_id, ProjectVersion.project_id
                )
                .join(Batch, Batch.id == Reservation.batch_id)
                .join(ProjectVersion, ProjectVersion.id == Batch.version_id)
                .where(Reservation.part_id == part.id)
            )
            raise HTTPException(
                409,
                {
                    "message": "实点数低于已预留量，须先处理受影响批次。",
                    "reservations": [dict(row._mapping) for row in db.execute(affected)],
                },
            )
        delta = payload.quantity - part.quantity
        if delta > 0:
            if payload.unit_price is None:
                raise HTTPException(422, "盘盈须确认单价。")
            price = to_micro(payload.unit_price)
            movement = book_receipt(
                db,
                part,
                delta,
                price * delta,
                actor,
                unit_price_micro=price,
                kind="count_gain",
                source=payload.reason,
            )
        elif delta < 0:
            amount = proportion(part.amount_micro, -delta, part.quantity)
            movement = record(
                db,
                part,
                "count_loss",
                delta,
                -amount,
                actor,
                price=proportion(part.amount_micro, 1, part.quantity),
                source=payload.reason,
            )
        else:
            movement = record(db, part, "count_check", 0, 0, actor, source=payload.reason)
        return {"id": movement.id, "part": serialize_part(part)}

    return mutate(db, key, f"part-count:{part_id}", payload.model_dump(), post)


def locked_open_batch(db: Session, batch_id: int):
    from .bom import Batch

    batch = require_row(db, Batch, batch_id, lock=True)
    if batch.status != "open":
        raise HTTPException(409, "该批次已结束或取消。")
    return batch


def post_reservation(batch_id: int, data: BatchQuantity, db: Session, key: str, *, release: bool):
    from .bom import planned_quantities

    def post():
        batch = locked_open_batch(db, batch_id)
        part = require_row(db, Part, data.part_id, lock=True)
        stock = batch_stock(db, batch.id, [part.sku])[part.sku]
        target = stock["reserved"] + (-data.quantity if release else data.quantity)
        if not release:
            pending = max(0, planned_quantities(db, batch).get(part.sku, 0) - stock["net_used"])
            if target > pending:
                raise HTTPException(409, f"{part.sku} 本批次仅待领 {pending} 颗。")
        change_reservation(db, part, batch_id, target)
        return {"id": part.id, "part": serialize_part(part), "batch_reserved": target}

    operation = "release" if release else "reserve"
    return mutate(db, key, f"batch-{operation}:{batch_id}", data.model_dump(), post)


@router.post("/batches/{batch_id}/reserve", response_model=ReservationResult)
def reserve(batch_id: int, payload: BatchQuantity, db: DB, actor: Actor, key: IdemKey):
    return post_reservation(batch_id, payload, db, key, release=False)


@router.post("/batches/{batch_id}/release", response_model=ReservationResult)
def release(batch_id: int, payload: BatchQuantity, db: DB, actor: Actor, key: IdemKey):
    return post_reservation(batch_id, payload, db, key, release=True)


def issue_stock(db: Session, part: Part, batch_id: int, quantity: int, actor: str) -> dict:
    reservation = db.get(Reservation, (batch_id, part.id))
    own = reservation.quantity if reservation else 0
    drawable = own + part.quantity - part.reserved
    if quantity > drawable:
        raise HTTPException(409, f"{part.sku} 本批次可领 {drawable} 颗。")
    price = proportion(part.amount_micro, 1, part.quantity)
    amount = proportion(part.amount_micro, quantity, part.quantity)
    change_reservation(db, part, batch_id, max(0, own - quantity))
    movement = record(db, part, "issue", -quantity, -amount, actor, batch_id=batch_id, price=price)
    return {"id": movement.id, "part": serialize_part(part)}


@router.post("/batches/{batch_id}/issue", response_model=StockResult)
def issue(batch_id: int, payload: BatchQuantity, db: DB, actor: Actor, key: IdemKey):
    def post():
        locked_open_batch(db, batch_id)
        part = require_row(db, Part, payload.part_id, lock=True)
        return issue_stock(db, part, batch_id, payload.quantity, actor)

    return mutate(db, key, f"batch-issue:{batch_id}", payload.model_dump(), post)


@router.post("/batches/{batch_id}/issues", response_model=MultiIssueResult)
def issue_many(batch_id: int, payload: MultipleIssues, db: DB, actor: Actor, key: IdemKey):
    def post():
        locked_open_batch(db, batch_id)
        part_ids = {item.part_id for item in payload.items}
        if len(part_ids) != len(payload.items):
            raise HTTPException(422, "同一领料单中的每个元件应只有一行。")
        parts = lock_parts(db, part_ids)
        return {
            "id": batch_id,
            "items": [
                issue_stock(db, parts[item.part_id], batch_id, item.quantity, actor) for item in payload.items
            ],
        }

    return mutate(db, key, f"batch-issue-many:{batch_id}", payload.model_dump(), post)


@router.post("/batches/{batch_id}/return", response_model=StockResult)
def return_issue(batch_id: int, payload: ReturnQuantity, db: DB, actor: Actor, key: IdemKey):
    def post():
        locked_open_batch(db, batch_id)
        original = require_row(db, Movement, payload.movement_id)
        if original.kind != "issue" or original.batch_id != batch_id:
            raise HTTPException(422, "退料须关联本批次的原始领料记录。")
        part = require_row(db, Part, original.part_id, lock=True)
        original = require_row(db, Movement, original.id, lock=True)
        returned = db.execute(
            select(Movement.quantity, Movement.amount_micro).where(Movement.original_id == original.id)
        ).all()
        prior_qty = sum(row.quantity for row in returned)
        prior_amount = sum(row.amount_micro for row in returned)
        cumulative = prior_qty + payload.quantity
        if cumulative > -original.quantity:
            raise HTTPException(409, f"原记录剩余可退 {-original.quantity - prior_qty} 颗。")
        amount = proportion(-original.amount_micro, cumulative, -original.quantity) - prior_amount
        movement = record(
            db,
            part,
            "return",
            payload.quantity,
            amount,
            actor,
            batch_id=batch_id,
            original_id=original.id,
            price=original.unit_price_micro,
        )
        return {"id": movement.id, "part": serialize_part(part)}

    return mutate(db, key, f"batch-return:{batch_id}", payload.model_dump(), post)


def filter_dates(query, date_from: date | None, date_to: date | None):
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "日期区间无效。")
    if date_from:
        query = query.where(Movement.occurred_on >= date_from)
    if date_to:
        query = query.where(Movement.occurred_on <= date_to)
    return query


@router.get("/parts/{part_id}/movements", response_model=list[MovementView])
def history(
    part_id: int,
    db: DB,
    actor: Actor,
    kind: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    batch_id: int | None = None,
):
    from .bom import Batch
    from .projects import ProjectVersion

    require_row(db, Part, part_id)
    query = (
        select(Movement, Batch.version_id, ProjectVersion.project_id)
        .outerjoin(Batch, Batch.id == Movement.batch_id)
        .outerjoin(ProjectVersion, ProjectVersion.id == Batch.version_id)
        .where(Movement.part_id == part_id)
    )
    if kind:
        query = query.where(Movement.kind == kind)
    if batch_id is not None:
        query = query.where(Movement.batch_id == batch_id)
    query = filter_dates(query, date_from, date_to).order_by(Movement.id.desc())
    # Returnability is cumulative regardless of filters on the history view.
    returns = defaultdict(int)
    for original_id, quantity in db.execute(
        select(Movement.original_id, Movement.quantity).where(
            Movement.part_id == part_id, Movement.kind == "return"
        )
    ):
        returns[original_id] += quantity
    corrections = defaultdict(int)
    corrected_price = {}
    for original_id, amount, price in db.execute(
        select(Movement.original_id, Movement.amount_micro, Movement.unit_price_micro)
        .where(Movement.part_id == part_id, Movement.kind == "price_correction")
        .order_by(Movement.id)
    ):
        corrections[original_id] += amount
        corrected_price[original_id] = price
    return [
        {
            "id": row.id,
            "part_id": row.part_id,
            "kind": row.kind,
            "quantity": row.quantity,
            "amount": money(row.amount_micro),
            "unit_price": money(row.unit_price_micro) if row.unit_price_micro is not None else None,
            "balance_quantity": row.balance_quantity,
            "balance_amount": money(row.balance_micro),
            "source": row.source,
            "supplier": row.supplier,
            "actor": row.actor,
            "occurred_on": row.occurred_on,
            "created_at": row.created_at,
            "original_id": row.original_id,
            "batch_id": row.batch_id,
            "version_id": version_id,
            "project_id": project_id,
            "returnable_quantity": -row.quantity - returns[row.id] if row.kind == "issue" else 0,
            "effective_receipt_amount": money(row.amount_micro + corrections[row.id])
            if row.kind in {"receipt", "opening"}
            else None,
            "effective_receipt_price": money(corrected_price.get(row.id, row.unit_price_micro))
            if row.kind in {"receipt", "opening"}
            else None,
        }
        for row, version_id, project_id in db.execute(query)
    ]


@router.get("/projects/{project_id}/usage", response_model=UsageReport)
def usage(
    project_id: int,
    db: DB,
    actor: Actor,
    version_id: int | None = None,
    batch_id: int | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
):
    from .bom import Batch, Snapshot
    from .projects import Project, ProjectVersion

    require_row(db, Project, project_id)
    if version_id is not None and require_row(db, ProjectVersion, version_id).project_id != project_id:
        raise HTTPException(404, "未在该项目中找到版本。")
    if batch_id is not None:
        batch = require_row(db, Batch, batch_id)
        version = require_row(db, ProjectVersion, batch.version_id)
        if version.project_id != project_id or (version_id is not None and version.id != version_id):
            raise HTTPException(404, "未在所选项目或版本中找到批次。")

    selection = [ProjectVersion.project_id == project_id]
    if version_id is not None:
        selection.append(Batch.version_id == version_id)
    if batch_id is not None:
        selection.append(Batch.id == batch_id)

    by_sku = defaultdict(
        lambda: {
            "part_id": None,
            "name": "",
            "planned": 0,
            "issued": 0,
            "returned": 0,
            "net_used": 0,
            "issued_micro": 0,
            "returned_micro": 0,
        }
    )
    plans = (
        select(Batch.sets, Snapshot.parts)
        .join(Snapshot, Snapshot.id == Batch.snapshot_id)
        .join(ProjectVersion, ProjectVersion.id == Batch.version_id)
        .where(*selection, Batch.status != "cancelled")
    )
    for sets, parts in db.execute(plans):
        for sku, qty in parts.items():
            by_sku[sku]["planned"] += sets * qty
    planned_skus = sorted(by_sku)
    for start in range(0, len(planned_skus), 500):
        for part in db.scalars(select(Part).where(Part.sku.in_(planned_skus[start : start + 500]))):
            by_sku[part.sku].update(part_id=part.id, name=part.name)
    actuals = (
        select(Movement, Part.sku, Part.name)
        .join(Part, Part.id == Movement.part_id)
        .join(Batch, Batch.id == Movement.batch_id)
        .join(ProjectVersion, ProjectVersion.id == Batch.version_id)
        .where(*selection, Movement.kind.in_(("issue", "return")))
    )
    for row, sku, name in db.execute(filter_dates(actuals, date_from, date_to)):
        entry = by_sku[sku]
        entry.update(part_id=row.part_id, name=name)
        if row.kind == "issue":
            entry["issued"] -= row.quantity
            entry["issued_micro"] -= row.amount_micro
        else:
            entry["returned"] += row.quantity
            entry["returned_micro"] += row.amount_micro
        entry["net_used"] -= row.quantity
    result = []
    total = 0
    for sku, entry in sorted(by_sku.items()):
        issued_micro = entry.pop("issued_micro")
        returned_micro = entry.pop("returned_micro")
        net = issued_micro - returned_micro
        total += net
        result.append(
            dict(
                sku=sku,
                **entry,
                issued_cost=money(issued_micro),
                returned_cost=money(returned_micro),
                net_cost=money(net),
            )
        )
    return {
        "project_id": project_id,
        "version_id": version_id,
        "batch_id": batch_id,
        "rows": result,
        "net_cost": money(total),
    }
