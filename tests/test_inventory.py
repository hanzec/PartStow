from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from partstow.inventory import MAX_INT, money, proportion, to_micro


def write(client, path, data, *, key=None, expected=None, method="POST"):
    headers = {"Idempotency-Key": key} if key else {}
    response = client.request(method, "/api" + path, json=data, headers=headers)
    assert response.status_code in ((200, 201) if expected is None else (expected,)), response.text
    return response.json()


def create_batch(client, project, version, quantity=3):
    snapshot = write(
        client,
        f"/projects/{project}/versions/{version}/bom-snapshots",
        {"assembly_filtered": True, "rows": [{"sku": "C42", "quantity": quantity}]},
    )
    return write(client, "/batches", {"version_id": version, "snapshot_id": snapshot["id"], "sets": 1})["id"]


def prepare(client):
    part = write(client, "/parts", {"sku": " c42 ", "name": "陶瓷电容", "location": "B1"})["id"]
    project = write(client, "/projects", {"name": "测试板"})["id"]
    versions = [write(client, f"/projects/{project}/versions", {"code": code})["id"] for code in ("A", "B")]
    batches = [create_batch(client, project, version) for version in versions]
    return part, project, versions, batches


def test_cost_across_versions_and_original_price_return(client):
    part, project, versions, (batch_a, batch_b) = prepare(client)
    item = lambda quantity: {"part_id": part, "quantity": quantity}
    # Unrelated same-named versions must never leak into a project report.
    other = write(client, "/projects", {"name": "其他项目"})["id"]
    foreign_version = write(client, f"/projects/{other}/versions", {"code": "A"})["id"]
    write(client, f"/parts/{part}/receive", {"quantity": 4, "unit_price": "1.0", "supplier": "立创商城"})
    issue = write(client, f"/batches/{batch_a}/issue", item(2))
    receipt = write(client, f"/parts/{part}/receive", {"quantity": 2, "unit_price": "3"})
    assert receipt["part"]["average_cost"] == "2.000000"
    write(client, f"/batches/{batch_b}/issue", item(1))
    wrong = {"movement_id": issue["id"], "quantity": 1}
    write(client, f"/batches/{batch_b}/return", wrong, expected=422)
    result = write(client, f"/batches/{batch_a}/return", wrong, key="return-transaction")
    assert write(client, f"/batches/{batch_a}/return", wrong, key="return-transaction") == result
    assert (result["part"]["quantity"], result["part"]["amount"], result["part"]["average_cost"]) == (
        4,
        "7.000000",
        "1.750000",
    )
    reports = [
        client.get(f"/api/projects/{project}/usage", params={"version_id": version}).json()
        for version in versions
    ]
    assert [r["net_cost"] for r in reports] == ["1.000000", "2.000000"]
    assert [r["rows"][0]["net_used"] for r in reports] == [1, 1]
    report = client.get(f"/api/projects/{project}/usage").json()
    assert (report["rows"][0]["planned"], report["net_cost"]) == (6, "3.000000")
    assert (
        client.get(f"/api/projects/{project}/usage", params={"version_id": foreign_version}).status_code
        == 404
    )
    history = client.get(f"/api/parts/{part}/movements", params={"kind": "issue"}).json()
    assert [(row["returnable_quantity"], row["version_id"]) for row in history] == [
        (1, versions[1]),
        (1, versions[0]),
    ]
    assert all(row["actor"] for row in history)


def test_exact_cost_residual_and_partial_returns(client):
    part, _, _, (batch, _) = prepare(client)
    write(client, f"/parts/{part}/receive", {"quantity": 3, "amount": "1"})
    issued = write(client, f"/batches/{batch}/issue", {"part_id": part, "quantity": 3})
    assert (issued["part"]["amount"], issued["part"]["average_cost"]) == ("0.000000", None)
    for expected in ("0.333333", "0.666667", "1.000000"):
        returned = write(client, f"/batches/{batch}/return", {"movement_id": issued["id"], "quantity": 1})
        assert returned["part"]["amount"] == expected
    write(client, f"/batches/{batch}/return", {"movement_id": issued["id"], "quantity": 1}, expected=409)
    write(client, f"/batches/{batch}/issue", {"part_id": part, "quantity": 2})
    cleared = write(client, f"/parts/{part}/count", {"quantity": 0, "reason": "丢失"})
    assert cleared["part"]["quantity"] == 0 and cleared["part"]["amount"] == money(0)


def test_reservations_protect_other_batches_and_count(client):
    part, project, versions, (batch_a, batch_b) = prepare(client)
    write(client, f"/parts/{part}/receive", {"quantity": 4, "unit_price": "0.1"})
    data = {"part_id": part, "quantity": 3}
    write(client, f"/batches/{batch_a}/reserve", data)
    write(client, f"/batches/{batch_b}/reserve", data, expected=409)
    write(client, f"/batches/{batch_b}/issue", data, expected=409)
    detail = write(client, f"/parts/{part}/count", {"quantity": 2, "reason": "实点不足"}, expected=409)
    assert detail["detail"]["reservations"] == [
        {"batch_id": batch_a, "quantity": 3, "version_id": versions[0], "project_id": project}
    ]
    write(client, f"/batches/{batch_b}/reserve", {"part_id": part, "quantity": 1})
    write(client, f"/batches/{batch_a}/issue", {"part_id": part, "quantity": 2})
    released = write(client, f"/batches/{batch_a}/release", {"part_id": part, "quantity": 1})
    assert (released["batch_reserved"], released["part"]["available"]) == (0, 1)
    write(client, f"/batches/{batch_b}", {"status": "cancelled"}, method="PATCH")
    write(client, f"/batches/{batch_b}/issue", {"part_id": part, "quantity": 1}, expected=409)
    assert client.get(f"/api/parts/{part}").json()["available"] == 2
    write(client, f"/batches/{batch_a}/reserve", {"part_id": part, "quantity": 2}, expected=409)


def test_concurrent_last_unit_and_duplicate_receipt(client):
    part, _, _, batches = prepare(client)
    barrier = Barrier(2)

    def receive_once(_):
        barrier.wait(5)
        return write(client, f"/parts/{part}/receive", {"quantity": 1, "unit_price": "5"}, key="one-receipt")

    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(pool.map(receive_once, range(2)))
    assert receipts[0] == receipts[1]
    write(
        client, f"/parts/{part}/receive", {"quantity": 2, "unit_price": "5"}, key="one-receipt", expected=409
    )
    barrier = Barrier(2)

    def compete(batch):
        barrier.wait(5)
        return client.post(f"/api/batches/{batch}/reserve", json={"part_id": part, "quantity": 1}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(compete, batches)) == [200, 409]
    balance = client.get(f"/api/parts/{part}").json()
    assert (balance["quantity"], balance["available"]) == (1, 0)
    assert len(client.get(f"/api/parts/{part}/movements").json()) == 1


def test_catalog_count_and_validated_decimal_bounds(client):
    part = write(client, "/parts", {"sku": "C42", "name": "电容", "model": "0402"})["id"]
    write(client, "/parts", {"sku": "c42"}, expected=409)
    write(client, "/parts", {"sku": "123"}, expected=422)
    write(client, f"/parts/{part}", {"location": "A-2"}, method="PATCH")
    assert client.get("/api/parts", params={"q": "电容", "unavailable": True}).json()[0]["location"] == "A-2"
    for fields in (
        {"quantity": True, "unit_price": "1"},
        {"quantity": 1},
        {"quantity": 1, "unit_price": "1", "amount": "1"},
        {"quantity": 1, "amount": "9223372036854.775808"},
        {"quantity": 1, "amount": "0.0000001"},
        {"quantity": 2, "unit_price": "9223372036854.775807"},
    ):
        write(client, f"/parts/{part}/receive", fields, expected=422)
    maximum = write(
        client,
        f"/parts/{part}/receive",
        {"quantity": 1, "amount": money(MAX_INT), "received_on": "2024-06-01"},
    )
    assert maximum["part"]["amount"] == money(MAX_INT)
    write(client, f"/parts/{part}/receive", {"quantity": 1, "amount": "0.000001"}, expected=422)
    old = write(client, f"/parts/{part}/receive", {"quantity": 1, "amount": "0", "received_on": "2024-01-05"})
    assert old["part"]["latest_price"] == money(MAX_INT)
    assert len(client.get(f"/api/parts/{part}/movements", params={"date_to": "2024-02-01"}).json()) == 1
    write(client, f"/parts/{part}", None, method="DELETE", expected=409)
    write(client, f"/parts/{part}/count", {"quantity": 3, "reason": "盘盈"}, expected=422)
    write(client, f"/parts/{part}/count", {"quantity": 1, "reason": "盘亏"})
    gain = write(client, f"/parts/{part}/count", {"quantity": 3, "reason": "盘盈", "unit_price": "0.20"})
    assert gain["part"]["quantity"] == 3


@pytest.mark.parametrize(
    ("amount", "n", "d", "expected"),
    [
        (1, 1, 2, 1),
        (1, 1, 3, 0),
        (MAX_INT, MAX_INT - 1, MAX_INT, MAX_INT - 1),
    ],
)
def test_exact_round_half_up(amount, n, d, expected):
    assert proportion(amount, n, d) == expected
    assert to_micro(money(amount)) == amount


def test_multi_line_issues_post_once_and_short_lines_roll_back_all(client):
    first, _, _, (batch, _) = prepare(client)
    second = write(client, "/parts", {"sku": "C001"})["id"]
    original = {"quantity": 1, "unit_price": "0.5"}
    for part in [first, second]:
        write(client, f"/parts/{part}/receive", original)
    first_line = {"part_id": first, "quantity": 1}
    write(client, f"/batches/{batch}/reserve", first_line)
    target = f"/batches/{batch}/issues"
    write(client, target, {"items": [first_line, {"part_id": second, "quantity": 2}]}, expected=409)
    first_balance = client.get(f"/api/parts/{first}").json()
    assert (first_balance["quantity"], first_balance["reserved"]) == (1, 1)
    assert len(client.get(f"/api/parts/{first}/movements").json()) == 1
    write(client, target, {"items": [first_line, first_line]}, expected=422)
    both = {"items": [first_line, {"part_id": second, "quantity": 1}]}
    issued = write(client, target, both, key="picklist-1")
    assert write(client, target, both, key="picklist-1") == issued
    assert len({item["id"] for item in issued["items"]}) == 2
    assert all(item["part"]["quantity"] == item["part"]["reserved"] == 0 for item in issued["items"])


def test_manual_price_correction_keeps_source_and_locks_prior_issue_cost(client):
    part, _, _, (batch, _) = prepare(client)
    receipts = f"/parts/{part}/receive"
    opening = write(client, receipts, {"quantity": 1, "unit_price": "2", "kind": "opening"})
    earlier = write(client, receipts, {"quantity": 1, "unit_price": "5", "received_on": "2025-01-14"})
    later = write(client, receipts, {"quantity": 2, "unit_price": "3", "received_on": "2025-02-01"})

    def path(movement):
        return f"/parts/{part}/movements/{movement['id']}/correct-price"

    corrected = write(client, path(opening), {"unit_price": "1", "reason": "期初单据"})
    assert corrected["part"]["amount"] == "12.000000"
    corrected = write(client, path(earlier), {"amount": "2", "reason": "收据实付"})
    assert corrected["part"]["latest_price"] == "3.000000"
    new_price = {"unit_price": "1.25", "reason": "核对发票"}
    corrected = write(client, path(later), new_price, key="invoice-update")
    assert write(client, path(later), new_price, key="invoice-update") == corrected
    assert (
        corrected["part"]["quantity"],
        corrected["part"]["amount"],
        corrected["part"]["latest_price"],
    ) == (4, "5.500000", "1.250000")
    corrected_again = write(client, path(later), {"amount": "4", "reason": "最终发票"})
    assert corrected_again["part"]["amount"] == "7.000000"
    adjustments = client.get(f"/api/parts/{part}/movements", params={"kind": "price_correction"}).json()
    assert all(row["quantity"] == 0 and row["actor"] for row in adjustments)
    assert [(row["original_id"], row["amount"], row["source"]) for row in adjustments[:2]] == [
        (later["id"], "1.500000", "最终发票"),
        (later["id"], "-3.500000", "核对发票"),
    ]
    receipt = client.get(f"/api/parts/{part}/movements", params={"kind": "receipt"}).json()[0]
    assert (
        receipt["amount"],
        receipt["unit_price"],
        receipt["effective_receipt_amount"],
        receipt["effective_receipt_price"],
    ) == ("6.000000", "3.000000", "4.000000", "2.000000")
    write(client, f"/batches/{batch}/issue", {"part_id": part, "quantity": 1})
    write(client, path(later), new_price, expected=409)
    assert client.get(f"/api/parts/{part}").json()["amount"] == "5.250000"


def test_price_correction_preserves_order_links_and_loss_cost(client):
    part = write(client, "/parts", {"sku": "C42"})["id"]
    imported = write(
        client, "/orders/import", {"csv_text": "order_number,sku,quantity,unit_price\nO1,C42,3,1"}
    )
    order, line = imported["order_ids"][0], imported["rows"][0]["line_id"]
    linked = write(client, f"/orders/{order}/receipts", {"items": [{"line_id": line, "quantity": 3}]})
    target = f"/parts/{part}/movements"
    correction = {"unit_price": "2", "reason": "收货单"}
    write(client, f"{target}/{linked['receipts'][0]['movement_id']}/correct-price", correction, expected=409)
    manual = write(client, f"/parts/{part}/receive", {"quantity": 1, "unit_price": "4"})
    write(client, f"/parts/{part}/count", {"quantity": 2, "reason": "盘亏"})
    write(client, f"{target}/{manual['id']}/correct-price", correction, expected=409)
    assert client.get(f"/api/parts/{part}").json()["amount"] == "3.500000"


def test_summary_counts_zero_availability_and_sums_beyond_single_sku_limit(client):
    part, _, _, (batch, _) = prepare(client)
    second = write(client, "/parts", {"sku": "C51"})["id"]
    write(client, "/parts", {"sku": "C140"})
    for selected, qty in [(part, 1), (second, 3)]:
        write(client, f"/parts/{selected}/receive", {"amount": money(MAX_INT), "quantity": qty})
    write(client, f"/batches/{batch}/reserve", {"part_id": part, "quantity": 1})
    summary = client.get("/api/inventory/summary").json()
    assert summary == {
        "sku_count": 3,
        "unavailable_sku_count": 2,
        "quantity": 4,
        "reserved": 1,
        "available": 3,
        "amount": money(2 * MAX_INT),
    }
