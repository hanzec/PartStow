import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import inspect
from sqlalchemy.engine import make_url

from partstow.core import make_engine


class ApiClient(TestClient):
    def request(self, method, url, **kwargs):
        headers = dict(kwargs.get("headers") or {})
        if method.upper() in {"POST", "PUT", "DELETE", "PATCH"} and not any(
            k.lower() == "idempotency-key" for k in headers
        ):
            headers["Idempotency-Key"] = str(uuid4())
        kwargs["headers"] = headers
        return super().request(method, url, **kwargs)


@pytest.fixture(scope="session")
def mysql_schema():
    """Only clean a new, empty, explicitly designated disposable test database."""
    url = os.getenv("PARTSTOW_TEST_DATABASE_URL")
    if not url:
        yield None
        return
    parsed = make_url(url)
    if parsed.get_backend_name() != "mysql" or not (parsed.database or "").endswith("_test"):
        pytest.fail("PARTSTOW_TEST_DATABASE_URL must select a disposable MySQL *_test database")
    engine = make_engine(url)
    if inspect(engine).get_table_names():
        pytest.fail("The disposable test database must initially be empty")
    from partstow.main import migrate
    from partstow.schema import metadata

    migrate(url)
    try:
        yield url
    finally:
        with engine.begin() as conn:
            metadata.drop_all(conn)
            conn.exec_driver_sql("DROP TABLE alembic_version")
        engine.dispose()


@pytest.fixture
def db_url(tmp_path, mysql_schema):
    from partstow.main import migrate

    if mysql_schema is None:
        url = f"sqlite:///{tmp_path / 'inventory.db'}"
        migrate(url)
        yield url
        return
    from partstow.schema import metadata

    yield mysql_schema
    engine = make_engine(mysql_schema)
    with engine.begin() as conn:
        for table in reversed(metadata.sorted_tables):
            for fk in table.foreign_keys:
                if fk.column.table is table and fk.parent.nullable:
                    conn.execute(table.update().values({fk.parent: None}))
            conn.execute(table.delete())
    engine.dispose()


@pytest.fixture
def client(db_url):
    from partstow.main import create_app

    app = create_app(db_url)
    with ApiClient(app, base_url="http://localhost", client=("127.0.0.1", 42101)) as c:
        yield c
