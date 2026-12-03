def test_bind_existing_project_and_keep_other_revisions_separate(client):
    first = client.post("/api/projects", json={"name": "温控板"}).json()["id"]
    other = client.post("/api/projects", json={"name": "电源板"}).json()["id"]
    rev = client.post(f"/api/projects/{first}/versions", json={"code": "A"}).json()["id"]
    assert client.post(f"/api/projects/{other}/versions", json={"code": "A"}).is_success
    assert client.get(f"/api/projects/{other}/versions/{rev}").status_code == 404
    bound = client.patch(f"/api/projects/{first}", json={"eda_project": "eda-temperature"})
    assert bound.json()["name"] == "温控板"

    token = client.post("/api/auth/plugin-tokens", json={"name": "lab"}).json()["token"]
    headers = {"Authorization": f"Bearer {token}"}
    projects = client.get("/api/eda/projects?eda_project=eda-temperature", headers=headers)
    assert [p["id"] for p in projects.json()] == [first]
    response = client.post(
        f"/api/eda/projects/{first}/versions/{rev}/bom-snapshots",
        json={"editor_project": "eda-power", "rows": [{"sku": "C10", "quantity": 1, "assembled": True}]},
        headers=headers,
    )
    assert response.status_code == 409
