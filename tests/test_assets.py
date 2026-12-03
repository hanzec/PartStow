from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4


def write(client, path, body, *, method="post", key=None, status=None):
    result = client.request(method, path, json=body, headers={"Idempotency-Key": key or str(uuid4())})
    assert result.status_code in ((200, 201) if status is None else (status,)), result.text
    return result.json()


def project_versions(client):
    project = write(client, "/api/projects", {"name": "温控板 " + uuid4().hex})["id"]
    versions = [
        write(client, f"/api/projects/{project}/versions", {"code": code})["id"]
        for code in ("Rev A", "Rev B")
    ]
    return project, *versions


def open_batch(client, project, version):
    base = f"/api/projects/{project}/versions/{version}"
    snapshot = write(
        client,
        base + "/bom-snapshots",
        {
            "scope": "Board",
            "variant": "default",
            "assembly_filtered": True,
            "rows": [{"sku": "C100", "quantity": 1}],
        },
    )
    batch = write(
        client,
        "/api/batches",
        {"version_id": version, "snapshot_id": snapshot["id"], "sets": 1, "name": "打样"},
    )
    return batch["id"]


def asset(client, project, version, kind):
    return write(
        client,
        f"/api/projects/{project}/versions/{version}/assets",
        {
            "sku": kind.upper() + "-001",
            "kind": kind,
            "name": "温控板",
            "specification": "4L" if kind == "pcb" else "0.12 mm",
            "location": "A1",
        },
    )["id"]


def receipt(client, asset_id, quantity, paid_minor, **fields):
    return write(
        client,
        f"/api/assets/{asset_id}/receipts",
        {
            "quantity": quantity,
            "paid_minor": paid_minor,
            "supplier": "PCB 厂",
            "order_ref": "PO-42",
            **fields,
        },
    )


def test_cost_attributed_to_purchase_version_and_stencil_reused(client):
    project, a, b = project_versions(client)
    batch_a = open_batch(client, project, a)
    batch_b = open_batch(client, project, b)
    board = asset(client, project, a, "pcb")
    stencil = asset(client, project, a, "stencil")
    receipt(client, board, 5, 5000)
    receipt(client, stencil, 1, 3000)

    assert write(client, f"/api/assets/{board}/uses", {"batch_id": batch_a, "quantity": 2})["on_hand"] == 3
    write(client, f"/api/assets/{board}/uses", {"batch_id": batch_b, "quantity": 1}, status=409)
    write(client, f"/api/assets/{stencil}/uses", {"batch_id": batch_b, "quantity": 1}, status=409)
    write(client, f"/api/assets/{stencil}/applicable-versions", {"version_ids": [a, b]}, method="put")

    body = {"batch_id": batch_b, "quantity": 1}
    key = str(uuid4())
    write(client, f"/api/assets/{stencil}/uses", {"batch_id": batch_a, "quantity": 1})
    first = write(client, f"/api/assets/{stencil}/uses", body, key=key)
    assert write(client, f"/api/assets/{stencil}/uses", body, key=key) == first
    assert first["on_hand"] == 1
    report_a = client.get(f"/api/projects/{project}/versions/{a}/assets").json()
    report_b = client.get(f"/api/projects/{project}/versions/{b}/assets").json()
    assert report_a["spend_minor_by_currency"] == {"CNY": 8000}
    assert report_b["spend_minor_by_currency"] == {}
    assert report_b["purchased_assets"] == []
    assert [row["id"] for row in report_b["applicable_stencils"]] == [stencil]
    assert [(row["kind"], row["quantity"], row["batch_id"]) for row in report_b["usage"]] == [
        ("stencil_use", 1, batch_b)
    ]
    report = client.get(f"/api/projects/{project}/assets").json()
    assert report["spend_minor_by_currency"] == {"CNY": 8000}
    assert len(report["usage"]) == 3

    write(client, f"/api/assets/{stencil}/scraps", {"quantity": 1, "reason": "破损"})
    write(client, f"/api/assets/{stencil}/uses", body, status=409)
    assert client.get(f"/api/assets/{stencil}").json()["on_hand"] == 0


def test_lot_traceability_shortages_and_cross_project_guards(client):
    project, a, _ = project_versions(client)
    other, foreign_version, _ = project_versions(client)
    batch = open_batch(client, project, a)
    board = asset(client, project, a, "pcb")
    stencil = asset(client, project, a, "stencil")
    # The same SKU can exist in another project.
    asset(client, other, foreign_version, "pcb")
    write(
        client,
        f"/api/projects/{project}/versions/{a}/assets",
        {
            "sku": "pcb-001",
            "kind": "pcb",
            "name": "duplicate",
        },
        status=409,
    )
    write(
        client,
        f"/api/assets/{stencil}/applicable-versions",
        {"version_ids": [foreign_version]},
        method="put",
        status=404,
    )
    write(client, f"/api/assets/{board}/applicable-versions", {"version_ids": [a]}, method="put", status=409)
    assert client.get(f"/api/projects/{other}/versions/{a}/assets").status_code == 404

    later = receipt(client, board, 2, 400, received_on="2025-03-20")
    earlier = receipt(client, board, 2, 500, currency="USD", received_on="2025-03-18")
    wrong_lot = receipt(client, stencil, 1, 100)
    write(client, f"/api/assets/{board}/uses", {"batch_id": batch, "quantity": 5}, status=409)
    write(
        client,
        f"/api/assets/{board}/uses",
        {
            "batch_id": batch,
            "quantity": 1,
            "receipt_id": wrong_lot["id"],
        },
        status=404,
    )
    assert client.get(f"/api/assets/{board}").json()["movements"] == []
    write(client, f"/api/assets/{board}/uses", {"batch_id": batch, "quantity": 3})
    details = client.get(f"/api/assets/{board}").json()
    assert details["spend_minor_by_currency"] == {"CNY": 400, "USD": 500}
    assert [(m["receipt_id"], m["quantity"]) for m in details["movements"]] == [
        (earlier["id"], 2),
        (later["id"], 1),
    ]
    assert [(r["id"], r["remaining"]) for r in details["receipts"]] == [(earlier["id"], 0), (later["id"], 1)]


def test_concurrent_asset_removals_serialize_on_sku(client):
    project, a, _ = project_versions(client)
    board = asset(client, project, a, "pcb")
    receipt(client, board, 1, 200)

    def scrap(_):
        result = client.post(
            f"/api/assets/{board}/scraps",
            json={"quantity": 1, "reason": "盘亏"},
            headers={"Idempotency-Key": str(uuid4())},
        )
        return result.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(scrap, range(2))) == [200, 409]
    detail = client.get(f"/api/assets/{board}").json()
    assert detail["on_hand"] == 0
    assert len(detail["movements"]) == 1
