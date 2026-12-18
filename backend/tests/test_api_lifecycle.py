"""End-to-end API tests for OpenLB clusters, routing, runtime drain, releases, certs, RBAC, and Prometheus."""

from fastapi.testclient import TestClient


def test_dual_engine_lifecycle_and_rbac(client: TestClient, admin_headers: dict):
    # 1. Health check, localized login error, and clean zero-preset factory DB
    assert client.get("/api/health").status_code == 200
    bad_login = client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
    assert bad_login.status_code == 401
    assert bad_login.json()["detail"] == "用户名或密码错误"

    clusters = client.get("/api/clusters", headers=admin_headers).json()
    assert clusters == []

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
    assert client.get("/api/metrics/ports", headers=v_hdr).status_code == 200
    assert client.post("/api/clusters", headers=v_hdr, json={"name": "denied", "engine": "nginx"}).status_code == 403

    # 3. Create custom Nginx cluster with free-form group, pool, backend server, SSL cert, and HTTPS listener
    cl_resp = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={
            "name": "staging-nginx-lb",
            "engine": "nginx",
            "environment": "公网入口",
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

    # 6. Create HAProxy cluster and import legacy HAProxy snippet
    hap_resp = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={
            "name": "core-haproxy-lb",
            "engine": "haproxy",
            "environment": "容器集群",
        },
    )
    assert hap_resp.status_code == 201, hap_resp.text
    hap_cl = hap_resp.json()
    imp = client.post(
        f"/api/clusters/{hap_cl['id']}/import-config",
        headers=admin_headers,
        json={
            "raw_config": "frontend fe_imported\n bind 0.0.0.0:9090\n default_backend be_imported\nbackend be_imported\n server s1 10.0.0.2:9090 check\n"
        },
    )
    assert imp.status_code == 200
    assert imp.json()["created_pools"] == 1

    # 7. Port metrics API, Prometheus metrics & audit logs
    pm = client.get("/api/metrics/ports?range=1h", headers=admin_headers)
    assert pm.status_code == 200
    pm_json = pm.json()
    assert pm_json["cluster_count"] == 2
    assert len(pm_json["ports"]) >= 2

    prom = client.get("/api/metrics/prometheus")
    assert prom.status_code == 200
    for metric_name in (
        "openlb_control_plane_up",
        "openlb_cluster_info",
        "openlb_cluster_vip_active",
        "openlb_cluster_vip_failover_active",
        "openlb_listener_enabled",
        "openlb_listener_active_connections",
        "openlb_pool_health_ratio",
        "openlb_backend_server_ready",
        "openlb_backend_server_up",
        "openlb_backend_server_weight",
        "openlb_backend_server_check_duration_ms",
        "openlb_ssl_cert_days_remaining",
        "openlb_ssl_cert_expiring_soon",
        "openlb_config_releases_total",
        "openlb_audit_events_total",
        "openlb_scrape_duration_seconds",
    ):
        assert metric_name in prom.text, f"Missing metric {metric_name}"

    prom_std = client.get("/metrics")
    assert prom_std.status_code == 200
    assert "openlb_build_info" in prom_std.text

    audits = client.get("/api/audit/logs", headers=admin_headers).json()
    assert audits["total"] >= 5

    # 8. Granular RBAC roles & instance scope isolation
    roles_resp = client.get("/api/auth/roles", headers=admin_headers)
    assert roles_resp.status_code == 200
    roles = roles_resp.json()
    role_codes = {r["code"] for r in roles}
    assert {"super_admin", "net_admin", "sre_ops", "traffic_duty", "cert_sec", "auditor"}.issubset(role_codes)

    # Create, update, and delete a custom role
    custom_role_resp = client.post(
        "/api/auth/roles",
        headers=admin_headers,
        json={
            "name": "灰度值班专员",
            "description": "仅允许查看与调整权重",
            "permissions": ["monitor:view", "lb:view", "pool:view", "pool:traffic"],
        },
    )
    assert custom_role_resp.status_code == 201, custom_role_resp.text
    custom_role_id = custom_role_resp.json()["id"]
    upd_role = client.put(
        f"/api/auth/roles/{custom_role_id}",
        headers=admin_headers,
        json={"permissions": ["monitor:view", "lb:view", "listener:view", "pool:view", "pool:traffic"]},
    )
    assert upd_role.status_code == 200
    assert "listener:view" in upd_role.json()["permissions"]

    # Create traffic_duty user scoped ONLY to staging-nginx-lb (cl_id)
    duty_resp = client.post(
        "/api/auth/users",
        headers=admin_headers,
        json={
            "username": "duty01",
            "display_name": "值班员A",
            "password": "Duty@123456",
            "role": "traffic_duty",
            "scope_type": "instances",
            "scope_values": [str(cl_id)],
        },
    )
    assert duty_resp.status_code == 201, duty_resp.text
    duty_user = duty_resp.json()
    assert duty_user["role_name"] == "发布值班员（流量调度）"
    assert duty_user["scope_type"] == "instances"

    duty_tok = client.post("/api/auth/login", json={"username": "duty01", "password": "Duty@123456"}).json()["access_token"]
    duty_hdr = {"Authorization": f"Bearer {duty_tok}"}

    # Scoped visibility: sees ONLY cl_id, NOT hap_cl
    duty_clusters = client.get("/api/clusters", headers=duty_hdr).json()
    assert [c["id"] for c in duty_clusters] == [cl_id]

    # Permitted: live weight adjustment on scoped cluster's backend server
    rt_ok = client.post(
        f"/api/routing/servers/{srv_id}/runtime",
        headers=duty_hdr,
        json={"state": "ready", "weight": 80, "apply_live": False},
    )
    assert rt_ok.status_code == 200
    assert rt_ok.json()["weight"] == 80

    # Denied by RBAC: cannot delete cluster, delete listener, view credentials, or manage users
    assert client.delete(f"/api/clusters/{cl_id}", headers=duty_hdr).status_code == 403
    assert client.delete(f"/api/routing/listeners/{lr_resp.json()['id']}", headers=duty_hdr).status_code == 403
    assert client.get("/api/credentials", headers=duty_hdr).status_code == 403
    assert client.get("/api/auth/users", headers=duty_hdr).status_code == 403

    # Denied by instance scope: cannot access topology of out-of-scope hap_cl
    assert client.get(f"/api/clusters/{hap_cl['id']}/topology", headers=duty_hdr).status_code == 403

    # Delete custom role and test user cleanly
    assert client.delete(f"/api/auth/roles/{custom_role_id}", headers=admin_headers).status_code == 200
    assert client.delete(f"/api/auth/users/{duty_user['id']}", headers=admin_headers).status_code == 200
