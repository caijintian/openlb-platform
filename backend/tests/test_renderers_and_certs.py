"""Unit tests for dual-engine config parsers, X.509 certificate formatter, and encryption."""

from app.services.cert_service import build_engine_cert_files, generate_self_signed_cert
from app.services.crypto_service import crypto_service
from app.services.renderer_service import (
    build_unified_diff,
    parse_existing_haproxy_cfg,
    parse_existing_nginx_conf,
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
