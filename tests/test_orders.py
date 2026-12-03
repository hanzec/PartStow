import base64
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from threading import Barrier

import pytest


def post(client, path, body, key=None):
    return client.post(path, json=body, headers={"Idempotency-Key": key} if key else {})


def checked(response):
    assert response.status_code == 200, response.text
    return response.json()


def make_order(client, csv_text, **options):
    result = checked(post(client, "/api/orders/import", {"csv_text": csv_text, **options}))
    return result["order_ids"][0], result["rows"][0]["line_id"]


def receive(client, order, items, key=None):
    return post(client, f"/api/orders/{order}/receipts", {"items": items}, key)


def test_csv_encoding_mapping_partial_receipts_and_dedup(client):
    text = '订单清单\n订单号,位置,商品编号,型号,订购数量,行实付金额\nPT01,42,c0123,"电阻,0603",3,1.00\n'
    body = {
        "csv_base64": base64.b64encode(text.encode("gb18030")).decode(),
        "encoding": "gb18030",
        "header_row": 2,
        "columns": {"source_line": "位置"},
    }
    preview = checked(post(client, "/api/orders/import/preview", body))
    assert preview["created"] == 1
    assert checked(client.get("/api/orders")) == []
    result = checked(post(client, "/api/orders/import", body))
    order, line = result["order_ids"][0], result["rows"][0]["line_id"]
    scan = checked(post(client, "/api/scan/resolve", {"label": "商品编号：C0123"}))
    assert scan["part"] is None
    assert [(r["id"], r["model"]) for r in scan["order_lines"]] == [(line, "电阻,0603")]

    items = [{"line_id": line, "quantity": 1}]
    first = checked(receive(client, order, items, key="bag-1"))
    assert Decimal(first["receipts"][0]["amount"]) == Decimal("0.333333")
    assert checked(receive(client, order, items, key="bag-1")) == first
    assert checked(post(client, "/api/orders/import", body))["already_imported"]
    assert receive(client, order, [{"line_id": line, "quantity": 3}]).status_code == 409

    # Reordered CSV columns and another encoding are matched by source row identity too.
    changed = {
        "csv_text": 'line_total,source_line,sku,model,quantity,order_number\n1.00,42,C0123,"电阻,0603",3,PT01'
    }
    assert checked(post(client, "/api/orders/import", changed))["duplicate"] == 1
    checked(receive(client, order, items))
    checked(receive(client, order, items))
    result = checked(client.get(f"/api/orders/{order}"))
    receipts = result["receipts"]
    assert [Decimal(x["amount"]) for x in receipts] == list(
        map(Decimal, ["0.333333", "0.333334", "0.333333"])
    )
    assert all(x["movement_id"] for x in receipts)
    assert result["lines"][0]["outstanding"] == 0
    scan = checked(post(client, "/api/scan/resolve", {"label": "C0123"}))
    assert scan["part"]["quantity"] == 3
    assert scan["order_lines"] == []


def test_invalid_rows_preview_atomic_confirmation_and_disambiguation(client):
    data = {
        "csv_text": "sku,quantity,unit_price,order_number\nC1,10,2.50,New\nC1,12,3.60,New\nC2,-1,1.00,New\nC9,2,0.50,OK\n"
    }
    result = checked(post(client, "/api/orders/import/preview", data))
    assert (result["created"], result["pending"]) == (1, 3)
    assert post(client, "/api/orders/import", data).status_code == 422
    assert checked(client.get("/api/orders")) == []
    data = {"csv_text": "行号,sku,quantity,unit_price\n1,C1,10,2.50\n2,C1,12,3.60\n", "order_number": "New"}
    imported = checked(post(client, "/api/orders/import", data))
    assert imported["created"] == 2
    scan = checked(post(client, "/api/scan/resolve", {"label": "C1", "order_id": imported["order_ids"][0]}))
    assert sorted(x["source_line"] for x in scan["order_lines"]) == ["1", "2"]
    ambiguous = checked(post(client, "/api/scan/resolve", {"label": "C1 / C2"}))
    assert ambiguous["status"] == "needs_review" and ambiguous["candidates"] == ["C1", "C2"]
    assert (
        checked(post(client, "/api/scan/resolve", {"label": "C1 / C2", "selected_sku": "C1"}))["sku"] == "C1"
    )


def test_missing_price_free_parts_and_conflicting_update(client):
    order, line = make_order(client, "order_number,sku,quantity\nB1,C91,12")
    assert receive(client, order, [{"line_id": line, "quantity": 1}]).status_code == 422
    first = checked(receive(client, order, [{"line_id": line, "quantity": 2, "unit_price": "0.25"}]))
    assert Decimal(first["receipts"][0]["amount"]) == Decimal("0.50")
    correction = {"csv_text": "order_number,sku,quantity,unit_price\nB1,C91,1,0.25"}
    assert post(client, "/api/orders/import", correction).status_code == 422
    line_view = checked(client.get(f"/api/orders/{order}"))["lines"][0]
    assert (line_view["ordered"], line_view["received"], Decimal(line_view["unit_price"])) == (
        12,
        2,
        Decimal("0.25"),
    )

    free_order, free_line = make_order(client, "order_number,sku,quantity,unit_price\nF1,C2,1,0")
    assert receive(client, free_order, [{"line_id": free_line, "quantity": 1}]).status_code == 422
    receipt = checked(
        receive(client, free_order, [{"line_id": free_line, "quantity": 1, "confirm_zero_price": True}])
    )
    assert Decimal(receipt["receipts"][0]["amount"]) == 0


def test_order_receiving_bulk_rolls_back(client):
    data = {"csv_text": "order_number,sku,quantity,unit_price\nA,C4,8,2.5\nA,C9,1,4"}
    result = checked(post(client, "/api/orders/import", data))
    order = result["order_ids"][0]
    ids = [r["line_id"] for r in result["rows"]]
    assert (
        receive(
            client, order, [{"line_id": ids[0], "quantity": 1}, {"line_id": ids[1], "quantity": 2}]
        ).status_code
        == 409
    )
    detail = checked(client.get(f"/api/orders/{order}"))
    assert detail["receipts"] == []
    assert all(line["received"] == 0 for line in detail["lines"])


def test_two_receivers_cannot_claim_the_same_last_bag(client):
    order, line = make_order(client, "order_number,sku,quantity,unit_price\nRace,C43,1,1")
    ready = Barrier(2)

    def claim(index):
        ready.wait(timeout=10)
        return receive(client, order, [{"line_id": line, "quantity": 1}], key=f"claim-{index}").status_code

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(claim, [1, 2]))
    assert sorted(results) == [200, 409]
    assert len(checked(client.get(f"/api/orders/{order}"))["receipts"]) == 1


@pytest.mark.parametrize(
    "body",
    [
        {"csv_base64": "not base64"},
        {"csv_text": "A,A\n1,2"},
        {"csv_text": "sku,quantity\nC4,2"},
        {"csv_text": "sku,quantity,order_number\nC4,2,A", "columns": {"sku": "dummy"}},
    ],
)
def test_input_errors(client, body):
    assert post(client, "/api/orders/import/preview", body).status_code == 422


def test_later_export_can_explicitly_match_old_line_without_reposting_receipt(client):
    order, old_line = make_order(client, "order_number,sku,quantity,unit_price\nA1,C77,3,4.0")
    receipt = checked(receive(client, order, [{"line_id": old_line, "quantity": 1}]))
    updated = {"csv_text": "order_number,行号,sku,quantity,unit_price\nA1,11,C77,5,4.0\nA1,12,C77,8,3.0"}
    preview = checked(post(client, "/api/orders/import/preview", updated))
    assert preview["pending"] == 2
    updated["line_matches"] = {"2": old_line}
    matched = checked(post(client, "/api/orders/import", updated))
    assert (matched["created"], matched["updated"]) == (1, 1)
    view = checked(client.get(f"/api/orders/{order}"))
    assert [row["outstanding"] for row in view["lines"]] == [4, 8]
    assert view["receipts"][0]["movement_id"] == receipt["receipts"][0]["movement_id"]
    assert view["lines"][0]["id"] == old_line
    assert view["lines"][0]["source_line"] == "11"
