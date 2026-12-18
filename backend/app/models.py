"""ORM data models for dual-engine HAProxy & Nginx control plane."""

from datetime import datetime, timezone
from typing import List, Optional

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Role(Base):
    __tablename__ = "roles"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    code: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(128))
    description: Mapped[str] = mapped_column(String(255), default="")
    is_builtin: Mapped[bool] = mapped_column(Boolean, default=False)
    permissions_json: Mapped[str] = mapped_column(Text, default="[]")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    display_name: Mapped[str] = mapped_column(String(128), default="")
    password_hash: Mapped[str] = mapped_column(String(256))
    role: Mapped[str] = mapped_column(String(64), default="sre_ops")
    scope_type: Mapped[str] = mapped_column(String(32), default="all")  # all|groups|instances
    scope_values_json: Mapped[str] = mapped_column(Text, default="[]")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    last_login_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Credential(Base):
    __tablename__ = "credentials"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    cred_type: Mapped[str] = mapped_column(String(32), default="ssh_password")  # ssh_password|ssh_key
    username: Mapped[str] = mapped_column(String(64), default="root")
    secret_enc: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    passphrase_enc: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    description: Mapped[str] = mapped_column(String(255), default="")
    created_by: Mapped[str] = mapped_column(String(64), default="admin")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class LBCluster(Base):
    __tablename__ = "lb_clusters"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    engine: Mapped[str] = mapped_column(String(32), default="haproxy")  # haproxy|nginx
    environment: Mapped[str] = mapped_column(String(64), default="")  # user-defined group tag
    description: Mapped[str] = mapped_column(String(255), default="")

    # Keepalived VRRP HA settings
    keepalived_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    vip_address: Mapped[str] = mapped_column(String(64), default="")
    vip_cidr: Mapped[int] = mapped_column(Integer, default=24)
    vrrp_router_id: Mapped[int] = mapped_column(Integer, default=51)
    vrrp_interface: Mapped[str] = mapped_column(String(64), default="eth0")
    vrrp_auth_pass_enc: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # Custom global / defaults snippet override
    global_custom_snippet: Mapped[str] = mapped_column(Text, default="")
    config_version: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    nodes: Mapped[List["LBNode"]] = relationship(
        "LBNode", back_populates="cluster", cascade="all, delete-orphan"
    )
    pools: Mapped[List["UpstreamPool"]] = relationship(
        "UpstreamPool", back_populates="cluster", cascade="all, delete-orphan"
    )
    listeners: Mapped[List["ListenerRoute"]] = relationship(
        "ListenerRoute", back_populates="cluster", cascade="all, delete-orphan"
    )
    snapshots: Mapped[List["ConfigSnapshot"]] = relationship(
        "ConfigSnapshot", back_populates="cluster", cascade="all, delete-orphan"
    )
    metric_samples: Mapped[List["PortMetricSample"]] = relationship(
        "PortMetricSample", back_populates="cluster", cascade="all, delete-orphan"
    )


class LBNode(Base):
    __tablename__ = "lb_nodes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    cluster_id: Mapped[int] = mapped_column(ForeignKey("lb_clusters.id"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    address: Mapped[str] = mapped_column(String(255))
    ssh_port: Mapped[int] = mapped_column(Integer, default=22)
    ssh_user: Mapped[str] = mapped_column(String(64), default="root")
    auth_method: Mapped[str] = mapped_column(String(32), default="password")  # password|key|credential
    password_enc: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    private_key_enc: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    credential_id: Mapped[Optional[int]] = mapped_column(ForeignKey("credentials.id"), nullable=True)

    role: Mapped[str] = mapped_column(String(32), default="master")  # master|backup|standalone
    vrrp_priority: Mapped[int] = mapped_column(Integer, default=100)

    # Engine runtime paths
    config_path: Mapped[str] = mapped_column(String(255), default="/etc/haproxy/haproxy.cfg")
    snippets_dir: Mapped[str] = mapped_column(String(255), default="/etc/nginx/conf.d")
    admin_socket: Mapped[str] = mapped_column(String(255), default="/run/haproxy/admin.sock")
    stub_status_url: Mapped[str] = mapped_column(String(255), default="http://127.0.0.1/nginx_status")
    dataplane_api_url: Mapped[str] = mapped_column(String(255), default="")

    # Observed live telemetry
    status: Mapped[str] = mapped_column(String(32), default="unknown")  # online|offline|degraded|unknown
    engine_version: Mapped[str] = mapped_column(String(128), default="")
    service_active: Mapped[bool] = mapped_column(Boolean, default=False)
    vip_holder: Mapped[bool] = mapped_column(Boolean, default=False)
    config_sha256: Mapped[str] = mapped_column(String(64), default="")
    expected_sha256: Mapped[str] = mapped_column(String(64), default="")
    drift_detected: Mapped[bool] = mapped_column(Boolean, default=False)
    drift_remote_content: Mapped[str] = mapped_column(Text, default="")
    active_conns: Mapped[int] = mapped_column(Integer, default=0)
    req_rate: Mapped[int] = mapped_column(Integer, default=0)
    err_5xx_count: Mapped[int] = mapped_column(Integer, default=0)
    in_mbps: Mapped[float] = mapped_column(Float, default=0.0)
    out_mbps: Mapped[float] = mapped_column(Float, default=0.0)
    last_error: Mapped[str] = mapped_column(String(512), default="")
    last_checked_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    cluster: Mapped["LBCluster"] = relationship("LBCluster", back_populates="nodes")


class UpstreamPool(Base):
    __tablename__ = "upstream_pools"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    cluster_id: Mapped[int] = mapped_column(ForeignKey("lb_clusters.id"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    protocol: Mapped[str] = mapped_column(String(16), default="http")  # http|tcp
    balance_algo: Mapped[str] = mapped_column(String(32), default="roundrobin")  # roundrobin|leastconn|source|uri
    health_check_type: Mapped[str] = mapped_column(String(16), default="http")  # http|tcp|none
    health_check_uri: Mapped[str] = mapped_column(String(255), default="/health")
    health_check_interval: Mapped[int] = mapped_column(Integer, default=3000)  # ms
    health_check_fall: Mapped[int] = mapped_column(Integer, default=3)
    health_check_rise: Mapped[int] = mapped_column(Integer, default=2)
    keepalive_conns: Mapped[int] = mapped_column(Integer, default=32)
    extra_options: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    cluster: Mapped["LBCluster"] = relationship("LBCluster", back_populates="pools")
    servers: Mapped[List["BackendServer"]] = relationship(
        "BackendServer", back_populates="pool", cascade="all, delete-orphan"
    )


class BackendServer(Base):
    __tablename__ = "backend_servers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    pool_id: Mapped[int] = mapped_column(ForeignKey("upstream_pools.id"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    address: Mapped[str] = mapped_column(String(255))
    port: Mapped[int] = mapped_column(Integer, default=80)
    weight: Mapped[int] = mapped_column(Integer, default=100)
    maxconn: Mapped[int] = mapped_column(Integer, default=1000)
    state: Mapped[str] = mapped_column(String(16), default="ready")  # ready|drain|maint
    is_backup: Mapped[bool] = mapped_column(Boolean, default=False)
    check_enabled: Mapped[bool] = mapped_column(Boolean, default=True)

    # Observed runtime stats
    runtime_status: Mapped[str] = mapped_column(String(32), default="UNKNOWN")  # UP|DOWN|DRAIN|MAINT|UNKNOWN
    active_sessions: Mapped[int] = mapped_column(Integer, default=0)
    check_duration_ms: Mapped[int] = mapped_column(Integer, default=0)
    last_check_reason: Mapped[str] = mapped_column(String(128), default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    pool: Mapped["UpstreamPool"] = relationship("UpstreamPool", back_populates="servers")


class SSLCertificate(Base):
    __tablename__ = "ssl_certificates"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    domains: Mapped[str] = mapped_column(String(512), default="")
    issuer: Mapped[str] = mapped_column(String(255), default="")
    not_before: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    not_after: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    cert_pem_enc: Mapped[str] = mapped_column(Text)
    key_pem_enc: Mapped[str] = mapped_column(Text)
    chain_pem_enc: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    source: Mapped[str] = mapped_column(String(32), default="manual")  # manual|self_signed|acme
    auto_renew: Mapped[bool] = mapped_column(Boolean, default=False)
    created_by: Mapped[str] = mapped_column(String(64), default="admin")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ListenerRoute(Base):
    __tablename__ = "listener_routes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    cluster_id: Mapped[int] = mapped_column(ForeignKey("lb_clusters.id"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    protocol: Mapped[str] = mapped_column(String(16), default="http")  # http|https|tcp
    bind_address: Mapped[str] = mapped_column(String(64), default="0.0.0.0")
    bind_port: Mapped[int] = mapped_column(Integer, default=80)
    domains: Mapped[str] = mapped_column(String(512), default="")
    path_prefix: Mapped[str] = mapped_column(String(255), default="/")
    acl_rules: Mapped[str] = mapped_column(Text, default="")
    default_pool_id: Mapped[Optional[int]] = mapped_column(ForeignKey("upstream_pools.id"), nullable=True)
    certificate_id: Mapped[Optional[int]] = mapped_column(ForeignKey("ssl_certificates.id"), nullable=True)

    ssl_redirect: Mapped[bool] = mapped_column(Boolean, default=False)
    http2_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    websocket_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    proxy_protocol: Mapped[bool] = mapped_column(Boolean, default=False)
    rate_limit_rps: Mapped[int] = mapped_column(Integer, default=0)
    ip_whitelist: Mapped[str] = mapped_column(String(512), default="")
    ip_blacklist: Mapped[str] = mapped_column(String(512), default="")
    custom_directives: Mapped[str] = mapped_column(Text, default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    cluster: Mapped["LBCluster"] = relationship("LBCluster", back_populates="listeners")


class ConfigSnapshot(Base):
    __tablename__ = "config_snapshots"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    cluster_id: Mapped[int] = mapped_column(ForeignKey("lb_clusters.id"), index=True)
    version: Mapped[int] = mapped_column(Integer, default=1)
    engine: Mapped[str] = mapped_column(String(32), default="haproxy")
    rendered_config: Mapped[str] = mapped_column(Text)
    rendered_upstreams: Mapped[str] = mapped_column(Text, default="")
    keepalived_master_cfg: Mapped[str] = mapped_column(Text, default="")
    keepalived_backup_cfg: Mapped[str] = mapped_column(Text, default="")
    diff_summary: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(32), default="published")  # published|rolled_back|failed|imported|staged
    canary_mode: Mapped[bool] = mapped_column(Boolean, default=True)
    publish_log: Mapped[str] = mapped_column(Text, default="")
    triggered_by: Mapped[str] = mapped_column(String(64), default="admin")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    cluster: Mapped["LBCluster"] = relationship("LBCluster", back_populates="snapshots")


class NotifyChannel(Base):
    __tablename__ = "notify_channels"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(128), unique=True)
    channel_type: Mapped[str] = mapped_column(String(32), default="wecom")  # wecom|dingtalk|feishu|webhook
    webhook_url_enc: Mapped[str] = mapped_column(Text)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    on_drift: Mapped[bool] = mapped_column(Boolean, default=True)
    on_failover: Mapped[bool] = mapped_column(Boolean, default=True)
    on_publish_fail: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    username: Mapped[str] = mapped_column(String(64), index=True)
    client_ip: Mapped[str] = mapped_column(String(64), default="")
    action: Mapped[str] = mapped_column(String(128), index=True)
    resource: Mapped[str] = mapped_column(String(255), default="")
    detail: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(32), default="success")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class PortMetricSample(Base):
    __tablename__ = "port_metric_samples"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    cluster_id: Mapped[int] = mapped_column(ForeignKey("lb_clusters.id"), index=True)
    listener_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("listener_routes.id", ondelete="SET NULL"), nullable=True, index=True
    )
    listener_name: Mapped[str] = mapped_column(String(128), index=True)
    bind_port: Mapped[int] = mapped_column(Integer, default=0)
    protocol: Mapped[str] = mapped_column(String(16), default="tcp")
    in_mbps: Mapped[float] = mapped_column(Float, default=0.0)
    out_mbps: Mapped[float] = mapped_column(Float, default=0.0)
    qps: Mapped[int] = mapped_column(Integer, default=0)
    active_conns: Mapped[int] = mapped_column(Integer, default=0)
    err_5xx: Mapped[int] = mapped_column(Integer, default=0)
    load_pct: Mapped[int] = mapped_column(Integer, default=0)
    sampled_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)

    cluster: Mapped["LBCluster"] = relationship("LBCluster", back_populates="metric_samples")
