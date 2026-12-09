"""Unified Prometheus exposition format renderer for Nightingale / Prometheus scraping."""

from datetime import datetime, timezone
from typing import List

from sqlalchemy.orm import Session

from ..models import BackendServer, LBCluster, LBNode, SSLCertificate, UpstreamPool


def render_prometheus_metrics(db: Session) -> str:
    """Export cluster node health, VIP holder, config drift, backend server state, and cert expiry metrics."""
    lines: List[str] = [
        "# HELP openlb_node_up LB node service health (1=online, 0=degraded/offline)",
        "# TYPE openlb_node_up gauge",
        "# HELP openlb_node_vip_holder Whether node currently holds Keepalived VIP",
        "# TYPE openlb_node_vip_holder gauge",
        "# HELP openlb_node_config_drift Whether remote config drifted from control plane",
        "# TYPE openlb_node_config_drift gauge",
        "# HELP openlb_node_active_connections Current active connections on LB node",
        "# TYPE openlb_node_active_connections gauge",
        "# HELP openlb_backend_server_ready Backend server state (1=ready, 0=drain/maint)",
        "# TYPE openlb_backend_server_ready gauge",
        "# HELP openlb_ssl_cert_days_remaining Remaining days until SSL certificate expiration",
        "# TYPE openlb_ssl_cert_days_remaining gauge",
    ]

    clusters = {c.id: c for c in db.query(LBCluster).all()}
    for node in db.query(LBNode).all():
        cl = clusters.get(node.cluster_id)
        if not cl:
            continue
        labels = f'cluster="{cl.name}",engine="{cl.engine}",node="{node.name}",address="{node.address}",role="{node.role}"'
        up_val = 1 if node.status == "online" else 0
        lines.append(f"openlb_node_up{{{labels}}} {up_val}")
        lines.append(f"openlb_node_vip_holder{{{labels}}} {1 if node.vip_holder else 0}")
        lines.append(f"openlb_node_config_drift{{{labels}}} {1 if node.drift_detected else 0}")
        lines.append(f"openlb_node_active_connections{{{labels}}} {node.active_conns}")

    pools = {p.id: p for p in db.query(UpstreamPool).all()}
    for srv in db.query(BackendServer).all():
        pool = pools.get(srv.pool_id)
        cl = clusters.get(pool.cluster_id) if pool else None
        if not pool or not cl:
            continue
        labels = f'cluster="{cl.name}",engine="{cl.engine}",pool="{pool.name}",server="{srv.name}",endpoint="{srv.address}:{srv.port}"'
        lines.append(f"openlb_backend_server_ready{{{labels}}} {1 if srv.state == 'ready' else 0}")

    now = datetime.now(timezone.utc)
    for cert in db.query(SSLCertificate).all():
        if cert.not_after:
            exp = cert.not_after if cert.not_after.tzinfo else cert.not_after.replace(tzinfo=timezone.utc)
            days_left = round((exp - now).total_seconds() / 86400.0, 2)
            lines.append(f'openlb_ssl_cert_days_remaining{{name="{cert.name}",domains="{cert.domains}"}} {days_left}')

    return "\n".join(lines) + "\n"
