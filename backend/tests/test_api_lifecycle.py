"""End-to-end API tests for OpenLB clusters, routing, runtime drain, releases, certs, RBAC, and Prometheus."""

from fastapi.testclient import TestClient


def test_dual_engine_lifecycle_and_rbac(client: TestClient, admin_headers: dict):
    # 1. Health check & seeded dual clusters
    assert client.get("/api/health").status_code == 200
    clusters = client.get("/api/clusters", headers=admin_headers).json()
    engines = {c["engine"] for c in clusters}
    assert {"haproxy", "nginx"}.issubset(engines)

    # 2. RBAC viewer isolation
    r_v = client.post(
        "/api/auth/users",
        headers=admin_headers,
        json={"username": "auditor01", "display_name": "Auditor", "password": "Viewer@123456", "role": "viewer"},
    )
    assert r_v.status_code == 201
    v_tok = client.post("/api/auth/login", json={"username": "auditor01", "password": "Viewer@123456"}).json()["access_token"]
    v_hdr = {"Authorization": f"Bearer {v_tok}"}
    assert client.get("/api/dashboard/summary", headers=v_hdr).status_code == 200
    assert client.post("/api/clusters", headers=v_hdr, json={"name": "denied", "engine": "nginx"}).status_code == 403

    # 3. Create custom Nginx cluster, pool, backend server, SSL cert, and HTTPS listener
    cl_resp = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={
            "name": "staging-nginx-lb",
            "engine": "nginx",
            "environment": "staging",
            "keepalived_enabled": True,
            "vip_address": "10.20.30.200",
            "vrrp_router_id": 88,
            "vrrp_interface": "eth0",
        },
    )
    assert cl_resp.status_code == 201, cl_resp.text
    cl_id = cl_resp.json()["id"]

    cert_resp = client.post(
        "/api/certificates/self-signed",
        headers=admin_headers,
        json={"name": "staging-tls", "common_name": "app.staging.local", "valid_days": 180},
    )
    assert cert_resp.status_code == 201, cert_resp.text
    cert_id = cert_resp.json()["id"]

    pool_resp = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={
            "cluster_id": cl_id,
            "name": "order_api",
            "protocol": "http",
            "balance_algo": "leastconn",
            "health_check_type": "http",
            "health_check_uri": "/health",
        },
    )
    assert pool_resp.status_code == 201, pool_resp.text
    pool_id = pool_resp.json()["id"]

    srv_resp = client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={
            "pool_id": pool_id,
            "name": "order-01",
            "address": "10.20.30.88",
            "port": 8080,
            "weight": 100,
        },
    )
    assert srv_resp.status_code == 201, srv_resp.text
    srv_id = srv_resp.json()["id"]

    lr_resp = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl_id,
            "name": "order_https",
            "protocol": "https",
            "bind_port": 443,
            "domains": "app.staging.local",
            "default_pool_id": pool_id,
            "certificate_id": cert_id,
            "websocket_enabled": True,
            "rate_limit_rps": 100,
        },
    )
    assert lr_resp.status_code == 201, lr_resp.text

    # 4. Runtime drain + weight update (offline DB mode)
    rt_resp = client.post(
        f"/api/routing/servers/{srv_id}/runtime",
        headers=admin_headers,
        json={"state": "drain", "weight": 0, "apply_live": False},
    )
    assert rt_resp.status_code == 200
    assert rt_resp.json()["state"] == "drain"

    # 5. Preview rendered config, Keepalived config, stage publish, and rollback
    prev = client.get(f"/api/releases/{cl_id}/preview", headers=admin_headers).json()
    assert "proxy_pass http://up_order_api;" in prev["rendered_config"]
    assert "server 10.20.30.88:8080" in prev["rendered_upstreams"]
    assert "down" in prev["rendered_upstreams"]
    assert "10.20.30.200/24" in prev["keepalived_master"]

    pub = client.post(
        f"/api/releases/{cl_id}/publish",
        headers=admin_headers,
        json={"canary_backup_first": True, "dry_run": True, "comment": "Initial staging release"},
    )
    assert pub.status_code == 200, pub.text
    snap_id = pub.json()["id"]

    rb = client.post(f"/api/releases/{cl_id}/rollback/{snap_id}?dry_run=true", headers=admin_headers)
    assert rb.status_code == 200, rb.text

    # 6. Import legacy HAProxy snippet into seeded HAProxy cluster
    hap_cl = next(c for c in clusters if c["engine"] == "haproxy")
    imp = client.post(
        f"/api/clusters/{hap_cl['id']}/import-config",
        headers=admin_headers,
        json={
            "raw_config": "frontend fe_imported\n bind 0.0.0.0:9090\n default_backend be_imported\nbackend be_imported\n server s1 10.0.0.2:9090 check\n"
        },
    )
    assert imp.status_code == 200
    assert imp.json()["created_pools"] == 1

    # 7. Prometheus metrics & audit logs
    prom = client.get("/api/metrics/prometheus")
    assert prom.status_code == 200
    assert "openlb_ssl_cert_days_remaining" in prom.text
    assert "openlb_backend_server_ready" in prom.text

    audits = client.get("/api/audit/logs", headers=admin_headers).json()
    assert audits["total"] >= 5
