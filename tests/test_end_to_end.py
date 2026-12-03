"""Accounting and stock claims through the public API, using the selected backend."""

import csv
from concurrent.futures import ThreadPoolExecutor
from io import StringIO
from threading import Barrier
from uuid import uuid4


def post(client, path, data):
    response = client.post(path, json=data)
    assert response.is_success, response.text
    return response.json()


def batch_for_version(client, project_id, version_code, sku, per_board=1, sets=1):
    versions = f"/api/projects/{project_id}/versions"
    version = post(client, versions, {"code": version_code})
    snapshot = post(
        client,
        f"{versions}/{version['id']}/bom-snapshots",
        {
            "assembly_filtered": True,
            "rows": [{"sku": sku, "quantity": per_board}],
        },
    )
    assert not snapshot["issues"]
    batch = post(
        client,
        "/api/batches",
        {
            "version_id": version["id"],
            "snapshot_id": snapshot["id"],
            "sets": sets,
        },
    )
    return batch["id"], version["id"]


def concurrent_posts(client, requests):
    """Start two HTTP requests together. Each endpoint opens its own DB session."""
    gate = Barrier(len(requests))

    def send(request):
        path, payload, key = request
        gate.wait(timeout=10)
        return client.post(path, json=payload, headers={"Idempotency-Key": key})

    with ThreadPoolExecutor(max_workers=len(requests)) as pool:
        return list(pool.map(send, requests))


def test_original_issue_cost_across_design_versions(client):
    project_id = post(client, "/api/projects", {"name": "Thermostat"})["id"]
    part_id = post(client, "/api/parts", {"sku": "C1001"})["id"]
    part_path = f"/api/parts/{part_id}"
    batch_a, rev_a = batch_for_version(client, project_id, "Rev A", "C1001", sets=2)
    batch_b, rev_b = batch_for_version(client, project_id, "Rev B", "C1001")

    post(client, f"{part_path}/receive", {"quantity": 4, "unit_price": "1"})
    issue_a = post(client, f"/api/batches/{batch_a}/issue", {"part_id": part_id, "quantity": 2})
    post(client, f"{part_path}/receive", {"quantity": 2, "unit_price": "3"})
    post(client, f"/api/batches/{batch_b}/issue", {"part_id": part_id, "quantity": 1})
    post(client, f"/api/batches/{batch_a}/return", {"movement_id": issue_a["id"], "quantity": 1})

    part = client.get(part_path).json()
    assert (part["quantity"], part["amount"], part["average_cost"]) == (4, "7.000000", "1.750000")
    usage_path = f"/api/projects/{project_id}/usage"
    for version, issued, returned, net_cost in [(rev_a, 2, 1, "1.000000"), (rev_b, 1, 0, "2.000000")]:
        report = client.get(usage_path, params={"version_id": version}).json()
        (row,) = report["rows"]
        assert row["sku"] == "C1001"
        assert (row["issued"], row["returned"], row["net_used"]) == (issued, returned, 1)
        assert row["net_cost"] == report["net_cost"] == net_cost
    assert client.get(usage_path).json()["net_cost"] == "3.000000"


def test_concurrent_retry_posts_one_receipt_then_distinct_batches_claim_last_part(client):
    sku = "C1002"
    part_id = post(client, "/api/parts", {"sku": sku})["id"]
    part_path = f"/api/parts/{part_id}"
    receipt_path = f"{part_path}/receive"
    same_key = str(uuid4())
    request = (receipt_path, {"quantity": 1, "unit_price": "0.02"}, same_key)
    first, retry = concurrent_posts(client, [request, request])
    assert first.is_success and retry.is_success, (first.text, retry.text)
    assert first.json() == retry.json()
    assert len(client.get(f"{part_path}/movements").json()) == 1
    conflict = client.post(
        receipt_path, json={"quantity": 2, "unit_price": "0.02"}, headers={"Idempotency-Key": same_key}
    )
    assert conflict.status_code == 409

    project_id = post(client, "/api/projects", {"name": "Last unit"})["id"]
    batches = [batch_for_version(client, project_id, version, sku)[0] for version in ("A", "B")]
    claim = {"part_id": part_id, "quantity": 1}
    results = concurrent_posts(
        client, [(f"/api/batches/{batch}/reserve", claim, str(uuid4())) for batch in batches]
    )
    assert sum(response.is_success for response in results) == 1, [r.text for r in results]
    assert sum(response.status_code == 409 for response in results) == 1
    winner = next(batch for batch, result in zip(batches, results) if result.is_success)
    loser = next(batch for batch, result in zip(batches, results) if not result.is_success)
    reserved = client.get(part_path).json()
    assert (reserved["quantity"], reserved["reserved"], reserved["available"]) == (1, 1, 0)
    assert client.post(f"/api/batches/{loser}/issue", json=claim).status_code == 409
    post(client, f"/api/batches/{winner}/issue", claim)
    cleared = client.get(part_path).json()
    assert (cleared["quantity"], cleared["reserved"], cleared["amount"]) == (0, 0, "0.000000")
    assert len(client.get(f"{part_path}/movements").json()) == 2


def test_purchase_export_reflects_other_projects_reservations_without_double_counting(client):
    sku = "C1003"
    part_id = post(client, "/api/parts", {"sku": sku})["id"]
    receive_path = f"/api/parts/{part_id}/receive"
    post(client, receive_path, {"quantity": 10, "unit_price": "0.01"})
    project_a = post(client, "/api/projects", {"name": "Controller"})["id"]
    project_b = post(client, "/api/projects", {"name": "Sensor"})["id"]
    batch_a, _ = batch_for_version(client, project_a, "A", sku, per_board=4)
    batch_b, _ = batch_for_version(client, project_b, "A", sku, per_board=3, sets=3)
    post(client, f"/api/batches/{batch_a}/reserve", {"part_id": part_id, "quantity": 4})

    def assert_export(expected):
        response = client.get(f"/api/batches/{batch_b}/purchase.csv")
        assert response.is_success, response.text
        rows = list(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        assert rows == [["立创商品编号", "需购数量"], *expected]

    assert_export([[sku, "3"]])
    post(client, f"/api/batches/{batch_b}/reserve", {"part_id": part_id, "quantity": 6})
    assert_export([[sku, "3"]])
    post(client, f"/api/batches/{batch_b}/issue", {"part_id": part_id, "quantity": 6})
    assert_export([[sku, "3"]])
    post(client, receive_path, {"quantity": 3, "unit_price": "0.01"})
    assert_export([])
    part = client.get(f"/api/parts/{part_id}").json()
    assert (part["quantity"], part["reserved"], part["available"]) == (7, 4, 3)
