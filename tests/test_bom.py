import csv
from io import StringIO

import pytest


def post(client, path, data):
    response = client.post(path, json=data)
    assert response.is_success, response.text
    return response.json()


@pytest.fixture
def version(client):
    project = post(client, "/api/projects", {"name": "温控板", "eda_project": "eda-01"})
    version = post(client, f"/api/projects/{project['id']}/versions", {"code": "Rev A"})
    return f"/api/projects/{project['id']}/versions/{version['id']}/bom-snapshots", version["id"]


def test_unresolved_references_csv_mapping_and_snapshot_immutability(client, version):
    path, version_id = version
    payload = {
        "scope": "all schematic pages",
        "variant": "带传感器",
        "editor_project": "eda-01",
        "columns": {"sku": "订货代码"},
        "csv_text": '\ufeff订货代码,位号,DNP,名称\r\n c42 ,U1.1,no,"门, A"\r\nC42,U1.2,no,"门, B"\r\n'
        "C42,R2,yes,不贴电阻\r\n,R3,no,待确认电阻\r\n",
    }
    previous = post(client, path, payload)
    assert post(client, path, payload)["id"] == previous["id"]
    assert previous["parts"] == [{"sku": "C42", "quantity": 1}]
    assert {problem["line"] for problem in previous["issues"]} == {5}
    assert previous["rows"][0]["raw"]["名称"] == "门, A"
    invalid = client.post(
        "/api/batches", json={"version_id": version_id, "snapshot_id": previous["id"], "sets": 2}
    )
    assert invalid.status_code == 409
    corrected = post(
        client, f"/api/bom-snapshots/{previous['id']}/resolve", {"edits": [{"line": 5, "sku": "C42"}]}
    )
    assert corrected["id"] != previous["id"]
    assert (corrected["issues"], corrected["parts"], corrected["parent_id"]) == (
        [],
        [{"sku": "C42", "quantity": 2}],
        previous["id"],
    )
    assert client.get(f"/api/bom-snapshots/{previous['id']}").json() == previous
    assert client.get(
        f"/api/bom-snapshots/{previous['id']}/compare", params={"other_id": corrected["id"]}
    ).json()["changes"] == [{"sku": "C42", "before": 1, "after": 2}]


def test_unknown_assembly_conflicting_positions_and_distinct_variants(client, version):
    path, _ = version
    rows = [
        {"sku": "C20", "reference": "C1", "assembled": True},
        {"sku": "C21", "reference": "C1", "assembled": True},
        {"sku": "C22", "reference": "C2"},
        {"sku": "C23", "reference": "C3,C4", "quantity": "1", "assembled": True},
    ]
    design = post(client, path, {"rows": rows})
    assert {issue["line"] for issue in design["issues"]} == {1, 2, 3, 4}
    assert design["parts"] == []
    fixed = post(
        client,
        f"/api/bom-snapshots/{design['id']}/resolve",
        {
            "edits": [
                {"line": 2, "exclude": True},
                {"line": 3, "assembled": False},
                {"line": 4, "quantity": 2},
            ]
        },
    )
    assert fixed["parts"] == [{"sku": "C20", "quantity": 1}, {"sku": "C23", "quantity": 2}]
    assert not fixed["issues"]
    variant = post(client, path, {"rows": rows, "variant": "alt"})
    assert variant["id"] != design["id"]
    assert client.post(path, json={"rows": rows, "editor_project": "unrelated"}).status_code == 409
    assert client.post(path, json={"csv_text": "a,a\n1,2"}).status_code == 422


def test_batch_updates_conflicts_export_and_freezing_after_any_issue(client, version):
    path, version_id = version
    snapshot = post(
        client,
        path,
        {"rows": [{"sku": "C123", "quantity": 3}, {"sku": "C99", "quantity": 1}], "assembly_filtered": True},
    )
    part = post(client, "/api/parts", {"sku": "C123"})
    post(client, f"/api/parts/{part['id']}/receive", {"quantity": 10, "unit_price": "0.20"})
    create = {"version_id": version_id, "snapshot_id": snapshot["id"], "sets": 3}
    first, second = (post(client, "/api/batches", create)["id"] for _ in range(2))
    for batch_id, quantity in [(first, 4), (second, 6)]:
        post(client, f"/api/batches/{batch_id}/reserve", {"part_id": part["id"], "quantity": quantity})
    preview = post(client, "/api/material-plans/preview", {"batch_id": second})
    by_sku = {row["sku"]: row for row in preview["rows"]}
    assert (
        by_sku["C123"]["planned"],
        by_sku["C123"]["available"],
        by_sku["C123"]["reserved"],
        by_sku["C123"]["shortage"],
        by_sku["C99"]["shortage"],
    ) == (9, 0, 6, 3, 3)
    path = f"/api/batches/{second}"
    download = client.get(f"{path}/purchase.csv")
    records = list(csv.reader(StringIO(download.content.decode("utf-8-sig"))))
    assert records == [["立创商品编号", "需购数量"], ["C123", "3"], ["C99", "3"]]
    # Keep the old plan and allocations when a stale update was not confirmed.
    assert client.patch(path, json={"sets": 1}).status_code == 409
    assert client.get(path).json()["sets"] == 3
    assert client.patch(path, json={"sets": 1, "reservations": {str(part["id"]): 2}}).is_success
    issued = post(client, f"{path}/issue", {"part_id": part["id"], "quantity": 2})
    movements = client.get(f"/api/parts/{part['id']}/movements").json()
    original = next(row for row in movements if row["kind"] == "issue")
    post(client, f"{path}/return", {"movement_id": original["id"], "quantity": 2})
    assert issued
    assert client.patch(path, json={"sets": 2}).status_code == 409
    assert client.patch(path, json={"status": "closed"}).is_success
    assert client.get(path + "/purchase.csv").status_code == 409
    assert client.patch(f"/api/batches/{first}", json={"status": "cancelled"}).is_success
    assert client.get(f"/api/parts/{part['id']}").json()["available"] == 10


def test_deduplication_of_reordered_rows_and_version_boundary(client, version):
    path, version_id = version
    sku_rows = [
        {"sku": " C9 ", "reference": "R2", "assembled": True},
        {"sku": "c9", "reference": "R1", "assembled": True},
    ]
    before = post(client, path, {"rows": sku_rows})
    after = post(client, path, {"rows": sku_rows[::-1]})
    assert before["id"] == after["id"]
    project_path = path.split("/versions/")[0]
    other_version = post(client, project_path + "/versions", {"code": "Rev B"})
    other = post(client, project_path + f"/versions/{other_version['id']}/bom-snapshots", {"rows": sku_rows})
    assert other["id"] != after["id"]
    body = {"version_id": version_id, "snapshot_id": other["id"], "sets": 3}
    assert client.post("/api/batches", json=body).status_code == 422
    demo = post(client, "/api/material-plans/preview", {"snapshot_id": after["id"], "sets": 3})
    assert demo["rows"][0]["shortage"] == 6


def test_editor_sync_preview_and_open_batch_listing(client, version):
    web_path, version_id = version
    editor_path = web_path.replace("/api/", "/api/eda/", 1)
    token = post(client, "/api/auth/plugin-tokens", {"name": "test editor"})["token"]
    headers = {"Authorization": f"Bearer {token}"}
    sync = client.post(
        editor_path,
        headers=headers,
        json={"assembly_filtered": True, "editor_project": "eda-01", "rows": [{"sku": "C20", "quantity": 1}]},
    )
    assert sync.is_success, sync.text
    spec = {"version_id": version_id, "snapshot_id": sync.json()["id"], "sets": 3}
    active, finished = (post(client, "/api/batches", spec) for _ in range(2))
    assert client.patch(f"/api/batches/{finished['id']}", json={"status": "closed"}).is_success
    pick = editor_path.removesuffix("/bom-snapshots") + "/batches"
    assert client.get(pick, headers=headers).json() == [active]
    wrong_project = post(client, "/api/projects", {"name": "another"})["id"]
    assert (
        client.get(
            f"/api/eda/projects/{wrong_project}/versions/{version_id}/batches", headers=headers
        ).status_code
        == 404
    )
    via_editor = client.post(
        "/api/eda/material-plans/preview", json={"batch_id": active["id"]}, headers=headers
    )
    via_web = post(client, "/api/material-plans/preview", {"batch_id": active["id"]})
    assert via_editor.json()["rows"] == via_web["rows"]
