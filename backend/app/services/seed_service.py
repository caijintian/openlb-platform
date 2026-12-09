"""Bootstrap default admin user and reference HAProxy/Nginx cluster blueprints."""

from sqlalchemy.orm import Session

from ..config import settings
from ..models import (
    BackendServer,
    ConfigSnapshot,
    LBCluster,
    LBNode,
    ListenerRoute,
    SSLCertificate,
    UpstreamPool,
    User,
)
from ..security import hash_password
from .cert_service import generate_self_signed_cert
from .crypto_service import crypto_service
from .renderer_service import render_haproxy_config, render_keepalived_config, render_nginx_configs


def seed_initial_data(db: Session) -> None:
    """Create initial admin account and sample HAProxy + Nginx HA cluster templates on empty DB."""
    if not db.query(User).filter(User.username == settings.default_admin_user).first():
        admin = User(
            username=settings.default_admin_user,
            display_name="系统管理员",
            password_hash=hash_password(settings.default_admin_password),
            role="admin",
            is_active=True,
        )
        db.add(admin)
        db.commit()

    if db.query(LBCluster).count() > 0:
        return

    # Seed one self-signed wildcard internal certificate
    cert_pem, key_pem, meta = generate_self_signed_cert("*.internal.local", "api.internal.local,web.internal.local", 365)
    sample_cert = SSLCertificate(
        name="internal-wildcard-cert",
        domains=meta["domains"],
        issuer=meta["issuer"],
        not_before=meta["not_before"],
        not_after=meta["not_after"],
        cert_pem_enc=crypto_service.encrypt(cert_pem) or "",
        key_pem_enc=crypto_service.encrypt(key_pem) or "",
        source="self_signed",
        auto_renew=False,
        created_by=settings.default_admin_user,
    )
    db.add(sample_cert)
    db.flush()

    # 1. HAProxy + Keepalived L4/L7 Reference Cluster
    hap_cluster = LBCluster(
        name="prod-edge-haproxy",
        engine="haproxy",
        environment="prod",
        description="核心入口 HAProxy + Keepalived 高可用集群",
        keepalived_enabled=True,
        vip_address="10.20.30.136",
        vip_cidr=24,
        vrrp_router_id=51,
        vrrp_interface="ens18",
        vrrp_auth_pass_enc=crypto_service.encrypt("openlb51"),
        config_version=1,
    )
    db.add(hap_cluster)
    db.flush()

    db.add_all(
        [
            LBNode(
                cluster_id=hap_cluster.id,
                name="ha01",
                address="10.20.30.134",
                ssh_port=22,
                ssh_user="root",
                auth_method="password",
                role="master",
                vrrp_priority=110,
                config_path="/etc/haproxy/haproxy.cfg",
                admin_socket="/run/haproxy/admin.sock",
                status="unknown",
                vip_holder=True,
            ),
            LBNode(
                cluster_id=hap_cluster.id,
                name="ha02",
                address="10.20.30.135",
                ssh_port=22,
                ssh_user="root",
                auth_method="password",
                role="backup",
                vrrp_priority=90,
                config_path="/etc/haproxy/haproxy.cfg",
                admin_socket="/run/haproxy/admin.sock",
                status="unknown",
                vip_holder=False,
            ),
        ]
    )

    k8s_pool = UpstreamPool(
        cluster_id=hap_cluster.id,
        name="k8s_apiserver",
        protocol="tcp",
        balance_algo="roundrobin",
        health_check_type="tcp",
        health_check_interval=3000,
        health_check_fall=3,
        health_check_rise=2,
    )
    db.add(k8s_pool)
    db.flush()
    db.add_all(
        [
            BackendServer(pool_id=k8s_pool.id, name="k8s-master01", address="10.20.30.128", port=6443, weight=100, state="ready", runtime_status="UP"),
            BackendServer(pool_id=k8s_pool.id, name="k8s-master02", address="10.20.30.129", port=6443, weight=100, state="ready", runtime_status="UP"),
            BackendServer(pool_id=k8s_pool.id, name="k8s-master03", address="10.20.30.130", port=6443, weight=100, state="ready", runtime_status="UP"),
        ]
    )

    db.add(
        ListenerRoute(
            cluster_id=hap_cluster.id,
            name="k8s_6443_tcp",
            protocol="tcp",
            bind_address="0.0.0.0",
            bind_port=6443,
            default_pool_id=k8s_pool.id,
            enabled=True,
        )
    )

    # 2. Nginx + Keepalived L7 Web Gateway Reference Cluster
    ngx_cluster = LBCluster(
        name="prod-web-nginx",
        engine="nginx",
        environment="prod",
        description="业务七层 Nginx + Keepalived 负载均衡集群",
        keepalived_enabled=True,
        vip_address="10.20.30.47",
        vip_cidr=24,
        vrrp_router_id=52,
        vrrp_interface="ens18",
        vrrp_auth_pass_enc=crypto_service.encrypt("openlb52"),
        config_version=1,
    )
    db.add(ngx_cluster)
    db.flush()

    db.add_all(
        [
            LBNode(
                cluster_id=ngx_cluster.id,
                name="nginx-ha01",
                address="10.20.30.45",
                ssh_port=22,
                ssh_user="root",
                auth_method="password",
                role="master",
                vrrp_priority=110,
                config_path="/etc/nginx/conf.d/openlb_routes.conf",
                snippets_dir="/etc/nginx/conf.d",
                stub_status_url="http://127.0.0.1/nginx_status",
                status="unknown",
                vip_holder=True,
            ),
            LBNode(
                cluster_id=ngx_cluster.id,
                name="nginx-ha02",
                address="10.20.30.46",
                ssh_port=22,
                ssh_user="root",
                auth_method="password",
                role="backup",
                vrrp_priority=90,
                config_path="/etc/nginx/conf.d/openlb_routes.conf",
                snippets_dir="/etc/nginx/conf.d",
                stub_status_url="http://127.0.0.1/nginx_status",
                status="unknown",
                vip_holder=False,
            ),
        ]
    )

    web_pool = UpstreamPool(
        cluster_id=ngx_cluster.id,
        name="portal_web_pool",
        protocol="http",
        balance_algo="leastconn",
        health_check_type="http",
        health_check_uri="/healthz",
        health_check_interval=5000,
        health_check_fall=3,
        health_check_rise=2,
        keepalive_conns=64,
    )
    db.add(web_pool)
    db.flush()
    db.add_all(
        [
            BackendServer(pool_id=web_pool.id, name="web01", address="10.20.30.246", port=8080, weight=100, state="ready", runtime_status="UP"),
            BackendServer(pool_id=web_pool.id, name="web02", address="10.20.30.247", port=8080, weight=100, state="ready", runtime_status="UP"),
        ]
    )

    db.add(
        ListenerRoute(
            cluster_id=ngx_cluster.id,
            name="portal_https_gateway",
            protocol="https",
            bind_address="0.0.0.0",
            bind_port=443,
            domains="web.internal.local,api.internal.local",
            path_prefix="/",
            default_pool_id=web_pool.id,
            certificate_id=sample_cert.id,
            http2_enabled=True,
            websocket_enabled=True,
            rate_limit_rps=200,
            enabled=True,
        )
    )
    db.flush()

    # Initial staged baseline snapshots
    hap_cfg = render_haproxy_config(db, hap_cluster)
    db.add(
        ConfigSnapshot(
            cluster_id=hap_cluster.id,
            version=1,
            engine="haproxy",
            rendered_config=hap_cfg,
            keepalived_master_cfg=render_keepalived_config(hap_cluster, "master", 110, "openlb51"),
            keepalived_backup_cfg=render_keepalived_config(hap_cluster, "backup", 90, "openlb51"),
            status="staged",
            publish_log="Initial baseline template created by OpenLB bootstrap.",
            triggered_by=settings.default_admin_user,
        )
    )

    ngx_routes, ngx_up = render_nginx_configs(db, ngx_cluster)
    db.add(
        ConfigSnapshot(
            cluster_id=ngx_cluster.id,
            version=1,
            engine="nginx",
            rendered_config=ngx_routes,
            rendered_upstreams=ngx_up,
            keepalived_master_cfg=render_keepalived_config(ngx_cluster, "master", 110, "openlb52"),
            keepalived_backup_cfg=render_keepalived_config(ngx_cluster, "backup", 90, "openlb52"),
            status="staged",
            publish_log="Initial baseline template created by OpenLB bootstrap.",
            triggered_by=settings.default_admin_user,
        )
    )
    db.commit()
