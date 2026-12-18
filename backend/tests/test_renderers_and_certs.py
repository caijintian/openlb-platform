"""Unit tests for dual-engine config parsers, X.509 certificate formatter, and encryption."""

import io
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.models import BackendServer, LBCluster, LBNode
from app.routers.clusters import _serialize_cluster
from app.services.cert_service import build_engine_cert_files, generate_self_signed_cert
from app.services.crypto_service import crypto_service
from app.services.renderer_service import (
    build_unified_diff,
    parse_existing_haproxy_cfg,
    parse_existing_nginx_conf,
    parse_keepalived_conf,
)
from app.services.ssh_service import (
    detect_nginx_include_dirs,
    format_clean_engine_version,
    reconcile_cluster_ha_state,
    rewrite_nginx_upstream_block,
)


def test_crypto_roundtrip_and_nonce_uniqueness():
    secret = "KeepalivedVRRP#2026!"
    enc1 = crypto_service.encrypt(secret)
    enc2 = crypto_service.encrypt(secret)
    assert enc1 != secret and enc1 != enc2
    assert crypto_service.decrypt(enc1) == secret
    assert crypto_service.decrypt(enc2) == secret


def test_self_signed_cert_and_cross_engine_pem_packaging():
    cert_pem, key_pem, meta = generate_self_signed_cert("gw.example.local", "api.example.local", 90)
    assert "gw.example.local" in meta["domains"]
    assert "api.example.local" in meta["domains"]

    files = build_engine_cert_files(cert_pem, key_pem)
    assert "BEGIN CERTIFICATE" in files["nginx_fullchain"]
    assert "PRIVATE KEY" in files["nginx_privkey"]
    assert "BEGIN CERTIFICATE" in files["haproxy_combined"]
    assert "PRIVATE KEY" in files["haproxy_combined"]


def test_parse_existing_haproxy_and_nginx_configs():
    hap = """
frontend fe_web
    bind 0.0.0.0:443 ssl crt /etc/haproxy/certs/site.pem
    mode http
    default_backend be_app

backend be_app
    mode http
    balance leastconn
    server app01 10.20.30.10:8080 weight 100 check
    server app02 10.20.30.11:8080 weight 50 disabled
"""
    parsed_h = parse_existing_haproxy_cfg(hap)
    assert len(parsed_h["frontends"]) == 1
    assert parsed_h["frontends"][0]["protocol"] == "https"
    assert len(parsed_h["backends"][0]["servers"]) == 2
    assert parsed_h["backends"][0]["servers"][1]["state"] == "maint"

    ngx = """
upstream api_pool {
    least_conn;
    server 10.20.30.20:9000 weight=10;
    server 10.20.30.21:9000 down;
}

server {
    listen 80;
    server_name api.demo.local;
    location / {
        proxy_pass http://api_pool;
    }
}
"""
    parsed_n = parse_existing_nginx_conf(ngx)
    assert parsed_n["upstreams"][0]["balance"] == "leastconn"
    assert parsed_n["upstreams"][0]["servers"][1]["state"] == "maint"
    assert parsed_n["servers"][0]["domains"] == "api.demo.local"

    diff = build_unified_diff("a\nb\n", "a\nc\n", "haproxy.cfg")
    assert "-b" in diff and "+c" in diff


def test_parse_keepalived_and_merged_listen_and_nginx_stream():
    ka = """
vrrp_instance VI_1 {
    state MASTER
    interface enp6s18
    virtual_router_id 88
    priority 110
    virtual_ipaddress {
        10.20.30.136/24 dev enp6s18 label enp6s18:1
    }
}
"""
    p_ka = parse_keepalived_conf(ka)
    assert p_ka is not None
    assert p_ka["vip_address"] == "10.20.30.136"
    assert p_ka["vip_cidr"] == 24
    assert p_ka["vrrp_router_id"] == 88
    assert p_ka["vrrp_interface"] == "enp6s18"

    hap_listen = """
defaults
    mode tcp

frontend prometheus
    bind :8405
    mode http
    http-request use-service prometheus-exporter

listen stats
    mode http
    bind 0.0.0.0:8888
    stats enable

listen jms-web
    bind 10.20.30.136:80
    mode http
    balance leastconn
    server 10.20.30.210 10.20.30.210:80 weight 1 check

listen kubernetes-api-6443
    bind 10.20.30.136:6443
    mode tcp
    server k8s-master01 10.20.30.128:6443 check
"""
    ph = parse_existing_haproxy_cfg(hap_listen)
    fe_ports = {fe["name"]: (fe["bind_port"], fe["protocol"]) for fe in ph["frontends"]}
    assert fe_ports == {"jms-web": (80, "http"), "kubernetes-api-6443": (6443, "tcp")}

    ngx_mixed = """
stream {
    upstream nacos_backend {
        server 10.20.30.228:8848;
    }
    server {
        listen 8848;
        proxy_pass nacos_backend;
    }
}
http {
    server {
        listen 80;
        server_name localhost;
        location /status {
            vhost_traffic_status_display;
        }
    }
    # server {
    #     listen 443 ssl;
    # }
    upstream ceph {
        ip_hash;
        server 10.20.30.11:8443;
    }
    server {
        listen 8000 ssl;
        server_name ceph01;
        location / {
            proxy_pass https://ceph;
            proxy_set_header Upgrade $http_upgrade;
        }
    }
}
"""
    pn = parse_existing_nginx_conf(ngx_mixed)
    up_map = {u["name"]: u["protocol"] for u in pn["upstreams"]}
    assert up_map == {"nacos_backend": "tcp", "ceph": "http"}
    srv_ports = {(s["bind_port"], s["protocol"], s["upstream"]) for s in pn["servers"]}
    assert srv_ports == {(8848, "tcp", "nacos_backend"), (8000, "https", "ceph")}


def test_quick_issue_and_file_upload_certificates(client: TestClient, admin_headers: dict):
    # 1. One-click quick issue with IP address SAN
    qi = client.post(
        "/api/certificates/quick-issue",
        headers=admin_headers,
        json={"domain_or_ip": "10.20.30.136", "san_domains": "lb.internal.local"},
    )
    assert qi.status_code == 201, qi.text
    cert_id = qi.json()["id"]
    assert "10.20.30.136" in qi.json()["domains"]

    # 2. Download CRT and KEY and re-upload as multipart file attachments
    crt_txt = client.get(f"/api/certificates/{cert_id}/download?kind=crt", headers=admin_headers).text
    key_txt = client.get(f"/api/certificates/{cert_id}/download?kind=key", headers=admin_headers).text
    assert "BEGIN CERTIFICATE" in crt_txt
    assert "PRIVATE KEY" in key_txt

    up = client.post(
        "/api/certificates/upload-file",
        headers=admin_headers,
        files={
            "cert_file": ("gateway.crt", io.BytesIO(crt_txt.encode("utf-8")), "application/x-pem-file"),
            "key_file": ("gateway.key", io.BytesIO(key_txt.encode("utf-8")), "application/x-pem-file"),
        },
        data={"name": ""},
    )
    assert up.status_code == 201, up.text
    assert "10.20.30.136" in up.json()["domains"]


def test_engine_version_normalization_and_nginx_include_rewrite():
    assert format_clean_engine_version("nginx", "bash: nginx: command not found") == ""
    assert format_clean_engine_version("nginx", "nginx version: nginx/1.20.2") == "Nginx 1.20.2"
    assert format_clean_engine_version("nginx", "nginx version: openresty/1.21.4.1") == "OpenResty 1.21.4.1"
    assert format_clean_engine_version("haproxy", "HA-Proxy version 2.0.33-1ubuntu0.1 2023/11/02") == "HAProxy 2.0.33"

    ngx_conf = """
events { worker_connections 10240; }
http {
    include mime.types;
    include /usr/local/nginx/conf.d/*.conf;
}
stream {
    include /usr/local/nginx/conf.d/stream/*.conf;
}
"""
    http_dir, stream_dir, has_h, has_s = detect_nginx_include_dirs(
        "/usr/local/nginx/conf/nginx.conf", ngx_conf, "/usr/local/nginx"
    )
    assert http_dir == "/usr/local/nginx/conf.d"
    assert stream_dir == "/usr/local/nginx/conf.d/stream"
    assert has_h is True and has_s is True

    vanilla_conf = "events {}\nhttp {\n    include mime.types;\n}\n"
    h2, s2, hh2, hs2 = detect_nginx_include_dirs(
        "/usr/local/nginx/conf/nginx.conf", vanilla_conf, "/usr/local/nginx"
    )
    assert h2 == "/usr/local/nginx/conf.d"
    assert s2 == "/usr/local/nginx/conf.d/stream"
    assert hh2 is False and hs2 is False

    ext_cfg = """
upstream ceph {
    ip_hash;
    server 10.20.30.11:8443 weight=1 max_fails=3 fail_timeout=10s;
    server 10.20.30.12:8443 weight=1 max_fails=3 fail_timeout=10s;
}
"""
    s_list = [
        BackendServer(address="10.20.30.11", port=8443, weight=5, state="ready", is_backup=False),
        BackendServer(address="10.20.30.12", port=8443, weight=1, state="maint", is_backup=False),
    ]
    rewritten, changed = rewrite_nginx_upstream_block(ext_cfg, "ceph", s_list)
    assert changed is True
    assert "ip_hash;" in rewritten
    assert "server 10.20.30.11:8443 weight=5 max_fails=3 fail_timeout=10s;" in rewritten
    assert "server 10.20.30.12:8443 weight=1 max_fails=3 fail_timeout=10s down;" in rewritten


def test_cluster_ha_vip_failover_and_failback_reconciliation(client: TestClient):
    _ = client
    db = SessionLocal()
    try:
        cl = LBCluster(
            name="ha-ngx-reconcile",
            engine="nginx",
            keepalived_enabled=True,
            vip_address="10.20.30.47",
            vip_cidr=24,
            vrrp_router_id=51,
            vrrp_interface="ens18",
        )
        db.add(cl)
        db.commit()
        db.refresh(cl)

        # Simulate user adding BACKUP node (.46) first, then MASTER node (.45)
        n_bak = LBNode(
            cluster_id=cl.id,
            name="10.20.30.46",
            address="10.20.30.46",
            role="master",
            vrrp_priority=100,
            status="online",
            vip_holder=False,
            engine_version="bash: nginx: command not found",
        )
        n_mas = LBNode(
            cluster_id=cl.id,
            name="10.20.30.45",
            address="10.20.30.45",
            role="backup",
            vrrp_priority=110,
            status="online",
            vip_holder=True,
            engine_version="nginx version: nginx/1.20.2",
        )
        db.add_all([n_bak, n_mas])
        db.commit()

        reconcile_cluster_ha_state(db, cl.id)
        db.refresh(n_bak)
        db.refresh(n_mas)
        db.refresh(cl)
        assert n_mas.role == "master" and n_mas.vip_holder is True
        assert n_bak.role == "backup" and n_bak.vip_holder is False

        ser1 = _serialize_cluster(cl)
        assert ser1["vip_holder_node"] == "10.20.30.45"
        assert ser1["vip_failover_active"] is False
        assert ser1["detected_engine_version"] == "Nginx 1.20.2"
        # Legacy bash stderr in n_bak must be sanitized to empty string
        bak_ser = next(x for x in ser1["nodes"] if x["name"] == "10.20.30.46")
        assert bak_ser["engine_version"] == ""

        # Simulate VIP failover from .45 (prio 110) to .46 (prio 100)
        n_mas.vip_holder = False
        n_bak.vip_holder = True
        db.commit()
        reconcile_cluster_ha_state(db, cl.id)
        db.refresh(n_bak)
        db.refresh(n_mas)
        db.refresh(cl)
        assert n_bak.role == "master" and n_bak.vip_holder is True
        assert n_mas.role == "backup" and n_mas.vip_holder is False

        ser2 = _serialize_cluster(cl)
        assert ser2["vip_holder_node"] == "10.20.30.46"
        assert ser2["vip_failover_active"] is True
    finally:
        db.close()


def test_standalone_cli_env_and_dotenv(tmp_path):
    import os
    from pathlib import Path
    from app.config import _load_dotenv_file

    env_f = tmp_path / ".env"
    env_f.write_text('OPENLB_PORT=19090\n# comment\nADMIN_USERNAME="ops_root"\n', encoding="utf-8")
    os.environ.pop("OPENLB_PORT", None)
    _load_dotenv_file(env_f)
    assert os.environ.get("OPENLB_PORT") == "19090"

    import openlb_cli
    ns = type("Args", (), {"env_file": str(env_f), "data_dir": str(tmp_path / "custom_data")})()
    openlb_cli._apply_prestart_env(ns)
    assert os.environ["OPENLB_ENV_FILE"] == str(env_f.resolve())
    assert Path(os.environ["DATA_DIR"]) == (tmp_path / "custom_data").resolve()
