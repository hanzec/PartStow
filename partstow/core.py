"""Database lifecycle, request identity and transactional command replay."""

import hashlib
import json
import os
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import Depends, Header, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from sqlalchemy import JSON, Engine, MetaData, String, create_engine, event, select
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column


class Base(DeclarativeBase):
    metadata = MetaData(
        naming_convention={
            "ix": "ix_%(table_name)s_%(column_0_name)s",
            "uq": "uq_%(table_name)s_%(column_0_N_name)s",
            "ck": "ck_%(table_name)s_%(column_0_name)s",
            "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
            "pk": "pk_%(table_name)s",
        }
    )


class Command(Base):
    __tablename__ = "commands"

    key_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    fingerprint: Mapped[str] = mapped_column(String(64))
    result: Mapped[dict] = mapped_column(JSON)


def utcnow() -> datetime:
    """Naive UTC, also used by MySQL DATETIME columns."""
    return datetime.now(UTC).replace(tzinfo=None)


def database_url() -> str:
    from .config import load_server_config

    return load_server_config().database_url


def make_engine(url: str) -> Engine:
    from .config import normalize_database_url

    url = normalize_database_url(url)
    dialect = make_url(url).get_backend_name()
    if dialect == "mysql":
        return create_engine(url, isolation_level="READ COMMITTED", pool_pre_ping=True)
    if dialect != "sqlite":
        raise ValueError("PARTSTOW_DATABASE_URL must select SQLite or MySQL")
    engine = create_engine(url, connect_args={"check_same_thread": False, "timeout": 20})

    @event.listens_for(engine, "connect")
    def configure_sqlite(connection, _):
        connection.isolation_level = None
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    @event.listens_for(engine, "begin")
    def begin_sqlite(connection):
        write = connection.get_execution_options().get("sqlite_write", False)
        connection.exec_driver_sql("BEGIN IMMEDIATE" if write else "BEGIN")

    return engine


def get_db(request: Request) -> Iterator[Session]:
    with request.app.state.sessions() as session:
        if session.get_bind().dialect.name == "sqlite" and request.method in {
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
        }:
            session.connection(execution_options={"sqlite_write": True})
        session.info["actor"] = getattr(request.state, "actor", None)
        yield session


def get_actor(request: Request) -> str:
    actor = getattr(request.state, "actor", None)
    if not actor:
        raise HTTPException(401, "Authentication required")
    return actor


DB = Annotated[Session, Depends(get_db)]
Actor = Annotated[str, Depends(get_actor)]
IdemKey = Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=200)]


def require_row[Row: Base](db: Session, model: type[Row], id: int, lock: bool = False) -> Row:
    query = select(model).where(model.id == id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row = db.scalar(query)
    if row is None:
        raise HTTPException(404, f"{model.__tablename__}: record {id} not found")
    return row


def mutate(
    db: Session,
    key: str,
    operation: str,
    payload: Any,
    action: Callable[[], dict],
) -> dict:
    """Claim a key and commit its result and domain changes in the same transaction."""
    key_hash = hashlib.sha256(key.encode()).hexdigest()
    canonical = json.dumps(
        jsonable_encoder([db.info.get("actor"), operation, payload]),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )
    fingerprint = hashlib.sha256(canonical.encode()).hexdigest()

    def replay(command: Command) -> dict:
        if command.fingerprint != fingerprint:
            raise HTTPException(409, "Idempotency-Key already used for another request")
        return command.result

    command = db.get(Command, key_hash)
    if command is not None:
        return replay(command)
    command = Command(key_hash=key_hash, fingerprint=fingerprint, result={})
    db.add(command)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        existing = db.get(Command, key_hash)
        if existing is None:
            raise
        return replay(existing)
    result = jsonable_encoder(action())
    command.result = result
    db.commit()
    return result
