"""Purchase order import, scan lookup and transactional receiving."""

from __future__ import annotations

import base64
import binascii
import csv
import hashlib
import io
import json
import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from datetime import date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import JSON, BigInteger, CheckConstraint, ForeignKey, String, UniqueConstraint, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Mapped, Session, mapped_column

from .core import DB, Actor, Base, IdemKey, mutate, require_row, utcnow
from .inventory import Part, book_receipt, ensure_part, money, normalize_sku, proportion, to_micro

router = APIRouter(tags=["orders"])
MAX_QUANTITY = 2_147_483_647
MAX_MONEY = 2**63 - 1


class PurchaseOrder(Base):
    __tablename__ = "purchase_orders"
    id: Mapped[int] = mapped_column(primary_key=True)
    identity: Mapped[str] = mapped_column(String(64), unique=True)
    number: Mapped[str] = mapped_column(String(100), index=True)
    supplier: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(default=utcnow)


class PurchaseLine(Base):
    __tablename__ = "purchase_lines"
    __table_args__ = (
        UniqueConstraint("order_id", "source_key"),
        CheckConstraint("received >= 0 AND ordered > 0 AND received <= ordered"),
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    order_id: Mapped[int] = mapped_column(ForeignKey("purchase_orders.id"), index=True)
    source_key: Mapped[str] = mapped_column(String(128))
    sku: Mapped[str] = mapped_column(String(64), index=True)
    name: Mapped[str] = mapped_column(String(180), default="")
    model: Mapped[str] = mapped_column(String(180), default="")
    package: Mapped[str] = mapped_column(String(120), default="")
    ordered: Mapped[int]
    received: Mapped[int] = mapped_column(default=0)
    unit_price_micro: Mapped[int | None] = mapped_column(BigInteger)
    total_micro: Mapped[int | None] = mapped_column(BigInteger)
    received_micro: Mapped[int] = mapped_column(BigInteger, default=0)


class OrderImport(Base):
    __tablename__ = "order_imports"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    order_ids: Mapped[list] = mapped_column(JSON)
    row_count: Mapped[int]


class PurchaseReceipt(Base):
    __tablename__ = "purchase_receipts"
    id: Mapped[int] = mapped_column(primary_key=True)
    line_id: Mapped[int] = mapped_column(ForeignKey("purchase_lines.id"), index=True)
    movement_id: Mapped[int] = mapped_column(ForeignKey("movements.id"), unique=True)
    quantity: Mapped[int]
    amount_micro: Mapped[int] = mapped_column(BigInteger)
    received_on: Mapped[date]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class OrderCSV(Input):
    csv_text: str | None = Field(default=None, max_length=4_000_000)
    csv_base64: str | None = Field(default=None, max_length=5_400_000)
    encoding: Literal["utf-8", "utf-8-sig", "gb18030"] = "utf-8-sig"
    supplier: str = Field(default="立创商城", min_length=1, max_length=120)
    order_number: str = Field(
        default="", max_length=100, description="Fallback when a CSV order number is blank"
    )
    columns: dict[str, str] = Field(
        default_factory=dict, description="Canonical field name to source column header"
    )
    header_row: int = Field(default=1, ge=1, le=100)
    line_matches: dict[int, int] = Field(
        default_factory=dict,
        description=(
            "Explicit mapping from a CSV row number to an existing fallback order line ID. "
            "Use the numbered preview when a later export introduces source line IDs."
        ),
    )

    @model_validator(mode="after")
    def check_source(self):
        if (self.csv_text is None) == (self.csv_base64 is None):
            raise ValueError("Supply exactly one of csv_text or csv_base64.")
        if not self.supplier.strip():
            raise ValueError("Supplier is required.")
        if len(set(self.line_matches.values())) != len(self.line_matches):
            raise ValueError("An existing line can be matched to only one CSV row.")
        return self


class ReceiptItem(Input):
    line_id: int = Field(gt=0)
    quantity: int = Field(gt=0, le=MAX_QUANTITY, strict=True)
    unit_price: str | None = Field(
        default=None, max_length=48, description="Fill in a missing order price (CNY)"
    )
    confirm_zero_price: bool = False


class Receive(Input):
    items: list[ReceiptItem] = Field(min_length=1, max_length=500)
    received_on: date | None = None

    @model_validator(mode="after")
    def distinct_line_ids(self):
        if len({item.line_id for item in self.items}) != len(self.items):
            raise ValueError("Combine quantities for a single order line before confirming.")
        return self


class Scan(Input):
    label: str = Field(min_length=1, max_length=4096)
    selected_sku: str | None = None
    order_id: int | None = Field(default=None, gt=0)


class ImportRowOut(BaseModel):
    row: int
    status: Literal["created", "updated", "duplicate", "pending"]
    order_number: str | None = None
    source_key: str | None = None
    line_id: int | None = None
    sku: str | None = None
    quantity: int | None = None
    unit_price: str | None = None
    line_total: str | None = None
    needs_price: bool | None = None
    message: str | None = None


class OrderImportOut(BaseModel):
    headers: list[str]
    columns: dict[str, str] = Field(default_factory=dict)
    digest: str
    order_ids: list[int]
    already_imported: bool
    created: int
    updated: int
    duplicate: int
    pending: int
    needs_price: int | None = None
    rows: list[ImportRowOut]


class OrderSummary(BaseModel):
    id: int
    number: str
    supplier: str
    created_at: datetime


class OrderLineOut(BaseModel):
    id: int
    order_id: int
    source_line: str
    sku: str
    name: str
    model: str
    package: str
    ordered: int
    received: int
    outstanding: int
    unit_price: str | None
    line_total: str | None
    received_amount: str
    needs_price: bool


class ReceiptOut(BaseModel):
    id: int
    line_id: int
    movement_id: int
    quantity: int
    amount: str


class ReceivedItemOut(ReceiptOut):
    outstanding: int


class HistoricalReceiptOut(ReceiptOut):
    received_on: date


class ReceiptConfirmation(BaseModel):
    order_id: int
    receipts: list[ReceivedItemOut]


class OrderDetail(OrderSummary):
    lines: list[OrderLineOut]
    receipts: list[HistoricalReceiptOut]


class ScannedLineOut(OrderLineOut):
    order_number: str


class ScannedPartOut(BaseModel):
    id: int
    sku: str
    name: str
    model: str
    package: str
    quantity: int


class ScanOut(BaseModel):
    status: Literal["matched", "new_sku", "needs_review"]
    candidates: list[str]
    sku: str | None
    part: ScannedPartOut | None
    order_lines: list[ScannedLineOut]


HEADERS = {
    "order_number": ["订单编号", "订单号", "订单标识"],
    "source_line": ["行号", "行项目号", "订单行号", "明细编号", "line_id"],
    "sku": ["立创商品编号", "立创编号", "商品编号", "商品编码", "物料编号", "LCSC Part Number"],
    "quantity": ["订购数量", "购买数量", "采购数量", "数量", "qty"],
    "unit_price": ["成交单价", "含税单价", "商品单价", "单价"],
    "line_total": ["行实付金额", "实付金额", "行金额", "金额", "小计"],
    "name": ["商品名称", "物料名称", "名称"],
    "model": ["制造商型号", "商品型号", "型号"],
    "package": ["封装", "封装形式"],
    "currency": ["币种", "货币"],
}


def _digest(*values) -> str:
    encoded = json.dumps(values, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def _csv_reader(body: OrderCSV):
    try:
        content = body.csv_text
        if content is None:
            raw = base64.b64decode(body.csv_base64, validate=True)
            content = raw.decode(body.encoding)
        content = content.removeprefix("\ufeff")
        reader = csv.reader(io.StringIO(content, newline=""), strict=True)
        for _ in range(body.header_row - 1):
            next(reader)
        headers = [h.strip() for h in next(reader)]
    except (UnicodeError, binascii.Error, StopIteration, csv.Error) as exc:
        raise HTTPException(422, "Could not decode the CSV or read the selected header row.") from exc
    folded = [h.casefold() for h in headers]
    if len(set(folded)) != len(folded) or not all(headers):
        raise HTTPException(422, {"message": "Headers must be unique and nonempty.", "headers": headers})
    bad_fields = set(body.columns) - HEADERS.keys()
    if bad_fields or set(body.columns.values()) - set(headers):
        raise HTTPException(
            422, {"message": "Invalid column mapping.", "headers": headers, "fields": list(HEADERS)}
        )
    columns = {}
    for field, synonyms in HEADERS.items():
        if field in body.columns:
            columns[field] = headers.index(body.columns[field])
            continue
        for alias in [field, *synonyms]:
            if alias.casefold() in folded:
                columns[field] = folded.index(alias.casefold())
                break
    if not {"sku", "quantity"} <= columns.keys() or (
        "order_number" not in columns and not body.order_number.strip()
    ):
        raise HTTPException(
            422, {"message": "Map SKU, quantity and order number (or supply a fallback).", "headers": headers}
        )
    if len(set(columns.values())) != len(columns):
        raise HTTPException(422, {"message": "Each column can supply only one field.", "headers": headers})
    digest = _digest(
        content, columns, body.header_row, body.order_number.strip(), body.supplier.strip(), body.line_matches
    )
    return reader, headers, columns, digest


def _number(text: str) -> int:
    if not re.fullmatch(r"[0-9]{1,10}", text):
        raise ValueError("Quantity must be a positive integer.")
    n = int(text)
    if not 0 < n <= MAX_QUANTITY:
        raise ValueError("Quantity is outside the supported range.")
    return n


def _parse_line(cells: dict, default_order: str) -> dict:
    number = cells.get("order_number") or default_order
    if not number or len(number) > 100:
        raise ValueError("Invalid order number.")
    qty = _number(cells["quantity"])
    sku = normalize_sku(cells["sku"])
    external = cells.get("source_line", "")
    if len(external) > 100:
        raise ValueError("Source line identifier is too long.")
    currency = cells.get("currency", "").upper()
    if currency not in {"", "CNY", "RMB", "人民币", "元", "￥", "¥"}:
        raise ValueError("Convert the price to CNY before importing.")
    unit_price = to_micro(cells["unit_price"]) if cells.get("unit_price") else None
    total = to_micro(cells["line_total"]) if cells.get("line_total") else None
    if total is None and unit_price is not None and qty * unit_price > MAX_MONEY:
        raise ValueError("Extended line price is outside the supported range.")
    for field, limit in (("name", 180), ("model", 180), ("package", 120)):
        if len(cells.get(field, "")) > limit:
            raise ValueError(f"{field} is too long.")
    return {
        "number": number,
        "source_key": "line:" + external if external else "sku:" + sku,
        "sku": sku,
        "ordered": qty,
        "name": cells.get("name", ""),
        "model": cells.get("model", ""),
        "package": cells.get("package", ""),
        "unit_price_micro": unit_price,
        "total_micro": total,
    }


def _read_rows(reader, headers, columns, fallback):
    rows = []
    try:
        for row_number, values in enumerate(reader, start=1):
            if not any(v.strip() for v in values):
                continue
            if len(rows) >= 10_000:
                raise HTTPException(422, "Import at most 10000 order lines at once.")
            if len(values) != len(headers):
                rows.append((row_number, None, "Row field count differs from the header."))
                continue
            try:
                cells = {field: values[index].strip() for field, index in columns.items()}
                data = _parse_line(cells, fallback)
            except (ValueError, HTTPException) as exc:
                message = exc.detail if isinstance(exc, HTTPException) else str(exc)
                rows.append((row_number, None, message))
            else:
                rows.append((row_number, data, None))
    except csv.Error as exc:
        raise HTTPException(422, f"Malformed CSV: {exc}") from exc
    if not rows:
        raise HTTPException(422, "The CSV contains no order lines.")
    return rows


def _load_order(db: Session, number: str, supplier: str, *, create: bool):
    identity = _digest(supplier, number)
    query = select(PurchaseOrder).where(PurchaseOrder.identity == identity)
    if create:
        query = query.with_for_update()
    order = db.scalar(query)
    if order or not create:
        return order
    try:
        with db.begin_nested():
            order = PurchaseOrder(identity=identity, number=number, supplier=supplier)
            db.add(order)
            db.flush()
        return order
    except IntegrityError:
        order = db.scalar(query)
        if order is None:
            raise
        return order


def _line_view(line: PurchaseLine) -> dict:
    return {
        "id": line.id,
        "order_id": line.order_id,
        "source_line": line.source_key.removeprefix("line:"),
        "sku": line.sku,
        "name": line.name,
        "model": line.model,
        "package": line.package,
        "ordered": line.ordered,
        "received": line.received,
        "outstanding": line.ordered - line.received,
        "unit_price": money(line.unit_price_micro) if line.unit_price_micro is not None else None,
        "line_total": money(line.total_micro) if line.total_micro is not None else None,
        "received_amount": money(line.received_micro),
        "needs_price": line.unit_price_micro is None and line.total_micro is None,
    }


def _prepare_matches(body, rows, lines_by_number, sku_keys):
    if not body.line_matches:
        return
    by_row = {body.header_row + position: data for position, data, _ in rows}
    by_id = {line.id: line for group in lines_by_number.values() for line in group.values()}
    for row_number, line_id in body.line_matches.items():
        data = by_row.get(row_number)
        line = by_id.get(line_id)
        if not data or line is None:
            raise HTTPException(
                422, {"row": row_number, "message": "Select an existing line and valid CSV row."}
            )
        number, key, sku = data["number"], data["source_key"], data["sku"]
        by_key = lines_by_number[number]
        if (
            by_key.get(line.source_key) is not line
            or line.sku != sku
            or not key.startswith("line:")
            or by_key.get(key, line) is not line
        ):
            raise HTTPException(
                422, {"row": row_number, "message": "Manual match conflicts with order, SKU or source ID."}
            )
        if line.source_key == key:
            continue
        if not line.source_key.startswith("sku:"):
            raise HTTPException(
                422, {"row": row_number, "message": "This line already has a different stable source ID."}
            )
        del by_key[line.source_key]
        by_key[key] = line
        sku_keys[number, sku].remove(line.source_key)
        sku_keys[number, sku].add(key)


def _changes_for_line(line: PurchaseLine | None, data: dict):
    fields = {k: v for k, v in data.items() if k != "number"}
    if line and fields["unit_price_micro"] is None and fields["total_micro"] is None:
        # Receivers can fill a price omitted from the supplier's file.
        fields["unit_price_micro"] = line.unit_price_micro
        fields["total_micro"] = line.total_micro
    qty, unit, total = fields["ordered"], fields["unit_price_micro"], fields["total_micro"]
    if total is None and unit is not None and unit * qty > MAX_MONEY:
        raise ValueError("Extended line price exceeds the supported range.")
    if line and line.received:
        if fields["sku"] != line.sku or qty < line.received:
            raise ValueError("This change conflicts with a received line. Review its receiving history.")
        received_cost = proportion(total, line.received, qty) if total is not None else line.received * unit
        if received_cost != line.received_micro:
            raise ValueError("Updated pricing conflicts with amounts already received.")
    return {k: v for k, v in fields.items() if not line or getattr(line, k) != v}


def _run_import(db: Session, body: OrderCSV, *, apply: bool) -> dict:
    reader, headers, columns, digest = _csv_reader(body)
    existing = db.get(OrderImport, digest)
    if existing:
        return {
            "headers": headers,
            "digest": digest,
            "order_ids": existing.order_ids,
            "already_imported": True,
            "created": 0,
            "updated": 0,
            "duplicate": existing.row_count,
            "pending": 0,
            "rows": [],
        }

    rows = _read_rows(reader, headers, columns, body.order_number.strip())
    valid = [data for _, data, _ in rows if data]
    key_counts = Counter((r["number"], r["source_key"]) for r in valid)
    sku_counts = Counter((r["number"], r["sku"]) for r in valid)
    orders = {
        n: _load_order(db, n, body.supplier.strip(), create=apply)
        for n in sorted({r["number"] for r in valid})
    }
    lines_by_number = defaultdict(dict)
    sku_keys = defaultdict(set)
    for number, order in orders.items():
        if order:
            for line in db.scalars(select(PurchaseLine).where(PurchaseLine.order_id == order.id)):
                lines_by_number[number][line.source_key] = line
                sku_keys[(number, line.sku)].add(line.source_key)

    _prepare_matches(body, rows, lines_by_number, sku_keys)
    output = []
    counts = Counter()
    for row, data, error in rows:
        detail = {"row": row + body.header_row}
        if not error:
            number, key, sku = data["number"], data["source_key"], data["sku"]
            order = orders[number]
            detail.update(
                order_number=number,
                sku=sku,
                source_key=key,
                quantity=data["ordered"],
                unit_price=money(data["unit_price_micro"]) if data["unit_price_micro"] is not None else None,
                line_total=money(data["total_micro"]) if data["total_micro"] is not None else None,
            )
            detail["needs_price"] = data["unit_price_micro"] is None and data["total_micro"] is None
            line = lines_by_number[number].get(key)
            previous_keys = sku_keys[(number, sku)]
            if key_counts[number, key] > 1 or key.startswith("sku:") and sku_counts[number, sku] > 1:
                error = "Multiple matching rows. Map a distinct source line identifier for each."
            elif not line and previous_keys and (key.startswith("sku:") or "sku:" + sku in previous_keys):
                error = "Ambiguous match to an existing order line. Check source line identifiers."
            else:
                try:
                    changes = _changes_for_line(line, data)
                except ValueError as exc:
                    error = str(exc)
                else:
                    if line and detail["needs_price"]:
                        detail["needs_price"] = line.unit_price_micro is None and line.total_micro is None
                    status = "created" if not line else "updated" if changes else "duplicate"
                    if apply and not line:
                        line = PurchaseLine(order_id=order.id, **changes)
                        db.add(line)
                        db.flush()
                    elif apply:
                        for field, value in changes.items():
                            setattr(line, field, value)
                    detail.update(status=status, line_id=line.id if line else None)
        if error:
            detail.update(status="pending", message=error)
        counts[detail["status"]] += 1
        output.append(detail)
    order_ids = [o.id for o in orders.values() if o]
    if apply:
        if counts["pending"]:
            raise HTTPException(
                422, {"message": "Resolve pending rows before confirming the import.", "rows": output}
            )
        # The order locks serialize writers even when the same file is confirmed under a second key.
        if db.get(OrderImport, digest) is None:
            db.add(OrderImport(digest=digest, row_count=len(output), order_ids=order_ids))
    return {
        "headers": headers,
        "columns": {k: headers[i] for k, i in columns.items()},
        "digest": digest,
        "order_ids": order_ids,
        "already_imported": False,
        **{k: counts[k] for k in ("created", "updated", "duplicate", "pending")},
        "needs_price": sum(bool(r.get("needs_price")) for r in output),
        "rows": output,
    }


@router.post("/api/orders/import/preview", response_model=OrderImportOut, response_model_exclude_unset=True)
def preview_order_import(body: OrderCSV, db: DB, actor: Actor):
    return _run_import(db, body, apply=False)


@router.post("/api/orders/import", response_model=OrderImportOut, response_model_exclude_unset=True)
def confirm_order_import(body: OrderCSV, db: DB, actor: Actor, key: IdemKey):
    # The replay record needs only a fingerprint, not a second copy of the CSV contents.
    return mutate(
        db,
        key,
        "orders.import",
        {"digest": _digest(body.model_dump(mode="json"))},
        lambda: _run_import(db, body, apply=True),
    )


@router.get("/api/orders", response_model=list[OrderSummary])
def list_orders(
    db: DB,
    actor: Actor,
    number: str | None = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
):
    query = select(PurchaseOrder)
    if number:
        query = query.where(PurchaseOrder.number.contains(number, autoescape=True))
    orders = db.scalars(query.order_by(PurchaseOrder.id.desc()).offset(offset).limit(limit))
    return [
        {"id": o.id, "number": o.number, "supplier": o.supplier, "created_at": o.created_at.isoformat()}
        for o in orders
    ]


@router.get("/api/orders/{order_id}", response_model=OrderDetail)
def get_order(order_id: int, db: DB, actor: Actor):
    order = require_row(db, PurchaseOrder, order_id)
    lines = db.scalars(
        select(PurchaseLine).where(PurchaseLine.order_id == order.id).order_by(PurchaseLine.id)
    )
    receipts = db.scalars(
        select(PurchaseReceipt)
        .join(PurchaseLine)
        .where(PurchaseLine.order_id == order.id)
        .order_by(PurchaseReceipt.id)
    )
    return {
        "id": order.id,
        "number": order.number,
        "supplier": order.supplier,
        "created_at": order.created_at,
        "lines": [_line_view(line) for line in lines],
        "receipts": [
            {
                "id": r.id,
                "line_id": r.line_id,
                "movement_id": r.movement_id,
                "quantity": r.quantity,
                "amount": money(r.amount_micro),
                "received_on": r.received_on.isoformat(),
            }
            for r in receipts
        ],
    }


@router.post("/api/orders/{order_id}/receipts", response_model=ReceiptConfirmation)
def receive_order(order_id: int, body: Receive, db: DB, actor: Actor, key: IdemKey):
    def apply():
        order = require_row(db, PurchaseOrder, order_id, lock=True)
        requested = {item.line_id: item for item in body.items}
        lines = db.scalars(
            select(PurchaseLine)
            .where(PurchaseLine.order_id == order.id, PurchaseLine.id.in_(requested))
            .order_by(PurchaseLine.id)
            .with_for_update()
        ).all()
        if len(lines) != len(requested):
            raise HTTPException(422, "Select lines belonging to this order.")
        result = []
        received_on = body.received_on or utcnow().date()
        for line in sorted(lines, key=lambda l: (l.sku, l.id)):
            item = requested[line.id]
            new_count = line.received + item.quantity
            if new_count > line.ordered:
                raise HTTPException(
                    409,
                    {
                        "message": "Received quantity exceeds order balance.",
                        "line_id": line.id,
                        "outstanding": line.ordered - line.received,
                    },
                )
            if item.unit_price is not None:
                price = to_micro(item.unit_price)
                if line.total_micro is not None or (
                    line.unit_price_micro is not None and price != line.unit_price_micro
                ):
                    raise HTTPException(
                        409, "Receiving price conflicts with imported price. Review the order."
                    )
                if price * line.ordered > MAX_MONEY:
                    raise HTTPException(422, "Extended line price exceeds the supported range.")
                line.unit_price_micro = price
            if line.total_micro is not None:
                amount = proportion(line.total_micro, new_count, line.ordered) - line.received_micro
                unit_price = proportion(line.total_micro, 1, line.ordered)
                free = line.total_micro == 0
            elif line.unit_price_micro is not None:
                amount = item.quantity * line.unit_price_micro
                unit_price = line.unit_price_micro
                free = unit_price == 0
            else:
                raise HTTPException(
                    422, {"message": "Confirm the missing purchase price.", "line_id": line.id}
                )
            if free and not item.confirm_zero_price:
                raise HTTPException(422, "Confirm that this is a zero-price receipt.")
            part = ensure_part(db, line.sku, name=line.name, model=line.model, package=line.package)
            movement = book_receipt(
                db,
                part,
                item.quantity,
                amount,
                actor,
                supplier=order.supplier,
                source=f"{order.number}/{line.source_key}",
                received_on=received_on,
                unit_price_micro=unit_price,
            )
            line.received = new_count
            line.received_micro += amount
            receipt = PurchaseReceipt(
                line_id=line.id,
                movement_id=movement.id,
                quantity=item.quantity,
                amount_micro=amount,
                received_on=received_on,
            )
            db.add(receipt)
            db.flush()
            result.append(
                {
                    "id": receipt.id,
                    "line_id": line.id,
                    "movement_id": movement.id,
                    "quantity": item.quantity,
                    "amount": money(amount),
                    "outstanding": line.ordered - new_count,
                }
            )
        return {"order_id": order_id, "receipts": result}

    return mutate(db, key, "orders.receive", {"order_id": order_id, **body.model_dump(mode="json")}, apply)


def outstanding_by_sku(db: Session, skus: Iterable[str]) -> dict[str, int]:
    requested = sorted(set(skus))
    result = {}
    for start in range(0, len(requested), 500):
        rows = db.execute(
            select(PurchaseLine.sku, func.sum(PurchaseLine.ordered - PurchaseLine.received))
            .where(
                PurchaseLine.sku.in_(requested[start : start + 500]),
                PurchaseLine.received < PurchaseLine.ordered,
            )
            .group_by(PurchaseLine.sku)
        )
        result.update((sku, int(qty)) for sku, qty in rows)
    return result


@router.post("/api/scan/resolve", response_model=ScanOut)
def resolve_scan(body: Scan, db: DB, actor: Actor):
    label = body.label.strip()
    codes = sorted(set(re.findall(r"(?<![A-Za-z0-9])C[0-9]+(?![A-Za-z0-9])", label.upper())))
    sku = None
    if body.selected_sku:
        sku = normalize_sku(body.selected_sku)
    elif len(codes) == 1 and (
        label.upper() == codes[0]
        or re.search(
            r'(?:商品编号|立创编号|LCSC(?: Part Number)?|productCode)["\s:=：]+["\s]*'
            + codes[0]
            + r"(?![A-Za-z0-9])",
            label,
            re.IGNORECASE,
        )
    ):
        sku = normalize_sku(codes[0])
    if not sku:
        return {"status": "needs_review", "candidates": codes, "sku": None, "part": None, "order_lines": []}
    part = db.scalar(select(Part).where(Part.sku == sku))
    query = (
        select(PurchaseLine, PurchaseOrder)
        .join(PurchaseOrder)
        .where(PurchaseLine.sku == sku, PurchaseLine.received < PurchaseLine.ordered)
    )
    if body.order_id is not None:
        query = query.where(PurchaseOrder.id == body.order_id)
    lines = [
        dict(order_number=order.number, **_line_view(line))
        for line, order in db.execute(query.order_by(PurchaseLine.id))
    ]
    return {
        "status": "matched" if part or lines else "new_sku",
        "candidates": codes,
        "sku": sku,
        "part": {
            "id": part.id,
            "sku": sku,
            "name": part.name,
            "model": part.model,
            "package": part.package,
            "quantity": part.quantity,
        }
        if part
        else None,
        "order_lines": lines,
    }
