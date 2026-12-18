"""Comprehensive Prometheus / OpenMetrics 0.0.4 exposition renderer for Prometheus & Nightingale scraping."""

from collections import defaultdict
from datetime import datetime, timedelta, timezone
import time
from typing import Dict, List, Optional, Tuple

from sqlalchemy import func
from sqlalchemy.orm import Session

from ..models import (
    AuditLog,
    BackendServer,
    ConfigSnapshot,
    LBCluster,
    LBNode,
    ListenerRoute,
    NotifyChannel,
    PortMetricSample,
    SSLCertificate,
    UpstreamPool,
)
from .ssh_service import format_clean_engine_version

_PROCESS_START_TS = time.time()


def _esc(val: object) -> str:
    """Escape Prometheus label value according to exposition format specification."""
    s = "" if val is None else str(val)
    return s.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _fmt_labels(pairs: Dict[str, object]) -> str:
    if not pairs:
        return ""
    inner = ",".join(f'{k}="{_esc(v)}"' for k, v in pairs.items())
    return "{" + inner + "}"


def _is_server_up(srv: BackendServer) -> bool:
    rt = (srv.runtime_status or "").upper()
    return srv.state == "ready" and not rt.startswith("DOWN") and not rt.startswith("MAINT")


def _to_unix_ts(dt: Optional[datetime]) -> float:
    if not dt:
        return 0.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return round(dt.timestamp(), 3)


def _emit_family(
    out: List[str],
    name: str,
    mtype: str,
    help_text: str,
    samples: List[Tuple[Dict[str, object], object]],
) -> None:
    out.append(f"# HELP {name} {help_text}")
    out.append(f"# TYPE {name} {mtype}")
    for labels, value in samples:
        out.append(f"{name}{_fmt_labels(labels)} {value}")


def render_prometheus_metrics(db: Session) -> str:
    """Export full-spectrum Prometheus metrics across control plane, HA clusters, nodes, listeners, pools, backends, SSL, releases, and audits."""
    t0 = time.monotonic()
    now = datetime.now(timezone.utc)
    lines: List[str] = []

    clusters = db.query(LBCluster).order_by(LBCluster.id.asc()).all()
    cluster_map = {c.id: c for c in clusters}
    nodes = db.query(LBNode).order_by(LBNode.id.asc()).all()
    pools = db.query(UpstreamPool).order_by(UpstreamPool.id.asc()).all()
    pool_map = {p.id: p for p in pools}
    servers = db.query(BackendServer).order_by(BackendServer.id.asc()).all()
    listeners = db.query(ListenerRoute).order_by(ListenerRoute.id.asc()).all()
    certs = db.query(SSLCertificate).order_by(SSLCertificate.id.asc()).all()

    nodes_by_cluster: Dict[int, List[LBNode]] = defaultdict(list)
    for n in nodes:
        nodes_by_cluster[n.cluster_id].append(n)

    pools_by_cluster: Dict[int, List[UpstreamPool]] = defaultdict(list)
    for p in pools:
        pools_by_cluster[p.cluster_id].append(p)

    listeners_by_cluster: Dict[int, List[ListenerRoute]] = defaultdict(list)
    for lr in listeners:
        listeners_by_cluster[lr.cluster_id].append(lr)

    servers_by_pool: Dict[int, List[BackendServer]] = defaultdict(list)
    for s in servers:
        servers_by_pool[s.pool_id].append(s)

    # Fetch latest PortMetricSample per listener_id for real-time listener throughput/conns/QPS/5xx
    latest_sample_by_listener: Dict[int, PortMetricSample] = {}
    if listeners:
        subq = (
            db.query(
                PortMetricSample.listener_id.label("lid"),
                func.max(PortMetricSample.id).label("max_id"),
            )
            .filter(PortMetricSample.listener_id.isnot(None))
            .group_by(PortMetricSample.listener_id)
            .subquery()
        )
        latest_rows = (
            db.query(PortMetricSample)
            .join(subq, PortMetricSample.id == subq.c.max_id)
            .all()
        )
        for row in latest_rows:
            if row.listener_id is not None:
                latest_sample_by_listener[row.listener_id] = row

    # =========================================================================
    # 1. Control Plane & Global Inventory Metrics
    # =========================================================================
    _emit_family(
        lines,
        "openlb_build_info",
        "gauge",
        "OpenLB control plane build and supported engine metadata",
        [({"version": "1.0.0", "engines": "haproxy,nginx,keepalived"}, 1)],
    )
    _emit_family(
        lines,
        "openlb_control_plane_up",
        "gauge",
        "Whether OpenLB control plane is up and serving scrapes (1=up)",
        [({}, 1)],
    )
    _emit_family(
        lines,
        "openlb_control_plane_uptime_seconds",
        "gauge",
        "Control plane process uptime in seconds",
        [({}, round(max(0.0, time.time() - _PROCESS_START_TS), 2))],
    )

    eng_counts: Dict[str, int] = {"haproxy": 0, "nginx": 0}
    for c in clusters:
        eng_counts[c.engine] = eng_counts.get(c.engine, 0) + 1
    _emit_family(
        lines,
        "openlb_clusters_total",
        "gauge",
        "Total managed load balancer clusters grouped by engine",
        [({"engine": eng}, cnt) for eng, cnt in sorted(eng_counts.items())],
    )
    _emit_family(
        lines,
        "openlb_inventory_total",
        "gauge",
        "Global control plane resource counts by resource kind",
        [
            ({"resource": "clusters"}, len(clusters)),
            ({"resource": "nodes"}, len(nodes)),
            ({"resource": "listeners"}, len(listeners)),
            ({"resource": "pools"}, len(pools)),
            ({"resource": "backend_servers"}, len(servers)),
            ({"resource": "ssl_certificates"}, len(certs)),
        ],
    )

    # =========================================================================
    # 2. Cluster & Keepalived HA Failover Metrics
    # =========================================================================
    cl_info_s: List[Tuple[Dict[str, object], object]] = []
    cl_nodes_tot_s: List[Tuple[Dict[str, object], object]] = []
    cl_nodes_on_s: List[Tuple[Dict[str, object], object]] = []
    cl_vip_active_s: List[Tuple[Dict[str, object], object]] = []
    cl_vip_failover_s: List[Tuple[Dict[str, object], object]] = []
    cl_cfg_ver_s: List[Tuple[Dict[str, object], object]] = []
    cl_lr_cnt_s: List[Tuple[Dict[str, object], object]] = []
    cl_pool_cnt_s: List[Tuple[Dict[str, object], object]] = []

    for c in clusters:
        c_nodes = nodes_by_cluster.get(c.id, [])
        online_cnt = sum(1 for n in c_nodes if n.status == "online")
        vip_holder = next((n for n in c_nodes if n.vip_holder and n.status != "offline"), None)
        max_prio = max((int(n.vrrp_priority or 0) for n in c_nodes), default=0)
        failover_active = bool(
            c.keepalived_enabled
            and c.vip_address
            and vip_holder is not None
            and len(c_nodes) > 1
            and int(vip_holder.vrrp_priority or 0) < max_prio
        )
        detected_ver = ""
        for n in sorted(c_nodes, key=lambda x: 0 if x.status == "online" else 1):
            cv = format_clean_engine_version(c.engine, n.engine_version or "")
            if cv and cv != "未安装":
                detected_ver = cv
                break

        base_lbl = {"cluster": c.name, "engine": c.engine}
        cl_info_s.append(
            (
                {
                    **base_lbl,
                    "engine_version": detected_ver or c.engine,
                    "vip": f"{c.vip_address}/{c.vip_cidr}" if (c.keepalived_enabled and c.vip_address) else "",
                    "vrid": c.vrrp_router_id if c.keepalived_enabled else 0,
                    "interface": c.vrrp_interface if c.keepalived_enabled else "",
                },
                1,
            )
        )
        cl_nodes_tot_s.append((base_lbl, len(c_nodes)))
        cl_nodes_on_s.append((base_lbl, online_cnt))
        cl_cfg_ver_s.append((base_lbl, int(c.config_version or 0)))
        cl_lr_cnt_s.append((base_lbl, len(listeners_by_cluster.get(c.id, []))))
        cl_pool_cnt_s.append((base_lbl, len(pools_by_cluster.get(c.id, []))))

        if c.keepalived_enabled and c.vip_address:
            vip_lbl = {
                **base_lbl,
                "vip": c.vip_address,
                "vrid": c.vrrp_router_id,
                "holder": vip_holder.name if vip_holder else "",
            }
            cl_vip_active_s.append((vip_lbl, 1 if vip_holder is not None else 0))
            cl_vip_failover_s.append((vip_lbl, 1 if failover_active else 0))

    _emit_family(lines, "openlb_cluster_info", "gauge", "Load balancer cluster metadata and detected engine version", cl_info_s)
    _emit_family(lines, "openlb_cluster_nodes_total", "gauge", "Total nodes registered in LB cluster", cl_nodes_tot_s)
    _emit_family(lines, "openlb_cluster_nodes_online", "gauge", "Online healthy nodes in LB cluster", cl_nodes_on_s)
    _emit_family(lines, "openlb_cluster_vip_active", "gauge", "Whether cluster Keepalived VIP is currently mounted on an online node (1=mounted, 0=unmounted)", cl_vip_active_s)
    _emit_family(lines, "openlb_cluster_vip_failover_active", "gauge", "Whether cluster VIP has failed over to a lower-priority backup node (1=failover active)", cl_vip_failover_s)
    _emit_family(lines, "openlb_cluster_config_version", "gauge", "Current published configuration revision number of LB cluster", cl_cfg_ver_s)
    _emit_family(lines, "openlb_cluster_listeners_total", "gauge", "Total configured listeners in LB cluster", cl_lr_cnt_s)
    _emit_family(lines, "openlb_cluster_pools_total", "gauge", "Total upstream backend pools in LB cluster", cl_pool_cnt_s)

    # =========================================================================
    # 3. LB Node Health, Traffic, QPS, 5xx, VIP & Heartbeat Metrics
    # =========================================================================
    n_up_s: List[Tuple[Dict[str, object], object]] = []
    n_svc_s: List[Tuple[Dict[str, object], object]] = []
    n_vip_s: List[Tuple[Dict[str, object], object]] = []
    n_prio_s: List[Tuple[Dict[str, object], object]] = []
    n_drift_s: List[Tuple[Dict[str, object], object]] = []
    n_conns_s: List[Tuple[Dict[str, object], object]] = []
    n_qps_s: List[Tuple[Dict[str, object], object]] = []
    n_5xx_s: List[Tuple[Dict[str, object], object]] = []
    n_in_mbps_s: List[Tuple[Dict[str, object], object]] = []
    n_out_mbps_s: List[Tuple[Dict[str, object], object]] = []
    n_in_bps_s: List[Tuple[Dict[str, object], object]] = []
    n_out_bps_s: List[Tuple[Dict[str, object], object]] = []
    n_checked_s: List[Tuple[Dict[str, object], object]] = []
    n_info_s: List[Tuple[Dict[str, object], object]] = []

    for node in nodes:
        cl = cluster_map.get(node.cluster_id)
        if not cl:
            continue
        lbl = {
            "cluster": cl.name,
            "engine": cl.engine,
            "node": node.name,
            "address": node.address,
            "role": node.role,
        }
        in_m = round(float(node.in_mbps or 0.0), 3)
        out_m = round(float(node.out_mbps or 0.0), 3)
        clean_ver = (
            "未安装"
            if node.engine_version == "未安装"
            else format_clean_engine_version(cl.engine, node.engine_version or "")
        )
        n_up_s.append((lbl, 1 if node.status == "online" else 0))
        n_svc_s.append((lbl, 1 if node.service_active else 0))
        n_vip_s.append((lbl, 1 if node.vip_holder else 0))
        n_prio_s.append((lbl, int(node.vrrp_priority or 0)))
        n_drift_s.append((lbl, 1 if node.drift_detected else 0))
        n_conns_s.append((lbl, int(node.active_conns or 0)))
        n_qps_s.append((lbl, int(node.req_rate or 0)))
        n_5xx_s.append((lbl, int(node.err_5xx_count or 0)))
        n_in_mbps_s.append((lbl, in_m))
        n_out_mbps_s.append((lbl, out_m))
        n_in_bps_s.append((lbl, round(in_m * 125000.0, 1)))
        n_out_bps_s.append((lbl, round(out_m * 125000.0, 1)))
        n_checked_s.append((lbl, _to_unix_ts(node.last_checked_at)))
        n_info_s.append(({**lbl, "engine_version": clean_ver or cl.engine}, 1))

    _emit_family(lines, "openlb_node_up", "gauge", "LB node overall health (1=online, 0=degraded/offline)", n_up_s)
    _emit_family(lines, "openlb_node_service_active", "gauge", "Whether underlying HAProxy/Nginx process is active on LB node", n_svc_s)
    _emit_family(lines, "openlb_node_vip_holder", "gauge", "Whether node currently holds Keepalived VIP", n_vip_s)
    _emit_family(lines, "openlb_node_vrrp_priority", "gauge", "Detected Keepalived VRRP priority of LB node", n_prio_s)
    _emit_family(lines, "openlb_node_config_drift", "gauge", "Whether remote config drifted from control plane", n_drift_s)
    _emit_family(lines, "openlb_node_active_connections", "gauge", "Current active connections on LB node", n_conns_s)
    _emit_family(lines, "openlb_node_requests_per_second", "gauge", "Current HTTP/L7 request rate (QPS) on LB node", n_qps_s)
    _emit_family(lines, "openlb_node_http_5xx_errors", "gauge", "Observed HTTP 5xx error count on LB node", n_5xx_s)
    _emit_family(lines, "openlb_node_inbound_mbps", "gauge", "Current inbound throughput in Mbps on LB node", n_in_mbps_s)
    _emit_family(lines, "openlb_node_outbound_mbps", "gauge", "Current outbound throughput in Mbps on LB node", n_out_mbps_s)
    _emit_family(lines, "openlb_node_inbound_bytes_per_second", "gauge", "Current inbound throughput in bytes/sec on LB node", n_in_bps_s)
    _emit_family(lines, "openlb_node_outbound_bytes_per_second", "gauge", "Current outbound throughput in bytes/sec on LB node", n_out_bps_s)
    _emit_family(lines, "openlb_node_last_probe_timestamp_seconds", "gauge", "Unix timestamp of last completed probe for LB node", n_checked_s)
    _emit_family(lines, "openlb_node_info", "gauge", "LB node static info including detected engine version", n_info_s)

    # =========================================================================
    # 4. Listener & Port-Level Real-Time Telemetry Metrics
    # =========================================================================
    lr_en_s: List[Tuple[Dict[str, object], object]] = []
    lr_in_s: List[Tuple[Dict[str, object], object]] = []
    lr_out_s: List[Tuple[Dict[str, object], object]] = []
    lr_qps_s: List[Tuple[Dict[str, object], object]] = []
    lr_conns_s: List[Tuple[Dict[str, object], object]] = []
    lr_5xx_s: List[Tuple[Dict[str, object], object]] = []
    lr_load_s: List[Tuple[Dict[str, object], object]] = []

    for lr in listeners:
        cl = cluster_map.get(lr.cluster_id)
        if not cl:
            continue
        c_nodes = nodes_by_cluster.get(cl.id, [])
        bind_host = (
            lr.bind_address
            if lr.bind_address and lr.bind_address not in ("0.0.0.0", "*", "::")
            else (
                cl.vip_address
                if (cl.keepalived_enabled and cl.vip_address)
                else (c_nodes[0].address if c_nodes else "0.0.0.0")
            )
        )
        endpoint = f"{bind_host}:{lr.bind_port}"
        pool_name = pool_map[lr.default_pool_id].name if (lr.default_pool_id and lr.default_pool_id in pool_map) else ""
        lbl_full = {
            "cluster": cl.name,
            "engine": cl.engine,
            "listener": lr.name,
            "protocol": lr.protocol,
            "endpoint": endpoint,
            "port": lr.bind_port,
            "pool": pool_name,
        }
        lbl_port = {
            "cluster": cl.name,
            "engine": cl.engine,
            "listener": lr.name,
            "protocol": lr.protocol,
            "endpoint": endpoint,
            "port": lr.bind_port,
        }
        lr_en_s.append((lbl_full, 1 if lr.enabled else 0))

        sp = latest_sample_by_listener.get(lr.id)
        lr_in_s.append((lbl_port, round(float(sp.in_mbps or 0.0), 3) if sp else 0.0))
        lr_out_s.append((lbl_port, round(float(sp.out_mbps or 0.0), 3) if sp else 0.0))
        lr_qps_s.append((lbl_port, int(sp.qps or 0) if sp else 0))
        lr_conns_s.append((lbl_port, int(sp.active_conns or 0) if sp else 0))
        lr_5xx_s.append((lbl_port, int(sp.err_5xx or 0) if sp else 0))
        lr_load_s.append((lbl_port, int(sp.load_pct or 0) if sp else 0))

    _emit_family(lines, "openlb_listener_enabled", "gauge", "Whether listener route is enabled (1=enabled, 0=disabled)", lr_en_s)
    _emit_family(lines, "openlb_listener_inbound_mbps", "gauge", "Latest sampled inbound bandwidth in Mbps for listener port", lr_in_s)
    _emit_family(lines, "openlb_listener_outbound_mbps", "gauge", "Latest sampled outbound bandwidth in Mbps for listener port", lr_out_s)
    _emit_family(lines, "openlb_listener_requests_per_second", "gauge", "Latest sampled QPS for listener port", lr_qps_s)
    _emit_family(lines, "openlb_listener_active_connections", "gauge", "Latest sampled active connections for listener port", lr_conns_s)
    _emit_family(lines, "openlb_listener_http_5xx_errors", "gauge", "Latest sampled HTTP 5xx errors for listener port", lr_5xx_s)
    _emit_family(lines, "openlb_listener_load_percent", "gauge", "Latest sampled normalized load percentage (0-100) for listener port", lr_load_s)

    # =========================================================================
    # 5. Upstream Pool Aggregated Health & Availability Metrics
    # =========================================================================
    p_tot_s: List[Tuple[Dict[str, object], object]] = []
    p_ok_s: List[Tuple[Dict[str, object], object]] = []
    p_down_s: List[Tuple[Dict[str, object], object]] = []
    p_drain_s: List[Tuple[Dict[str, object], object]] = []
    p_maint_s: List[Tuple[Dict[str, object], object]] = []
    p_ratio_s: List[Tuple[Dict[str, object], object]] = []

    for pool in pools:
        cl = cluster_map.get(pool.cluster_id)
        if not cl:
            continue
        p_srvs = servers_by_pool.get(pool.id, [])
        tot = len(p_srvs)
        ok_cnt = sum(1 for s in p_srvs if _is_server_up(s))
        drain_cnt = sum(1 for s in p_srvs if s.state == "drain")
        maint_cnt = sum(1 for s in p_srvs if s.state == "maint")
        down_cnt = sum(
            1
            for s in p_srvs
            if s.state == "ready" and (s.runtime_status or "").upper().startswith("DOWN")
        )
        ratio = round(ok_cnt / tot, 4) if tot > 0 else 1.0
        lbl = {
            "cluster": cl.name,
            "engine": cl.engine,
            "pool": pool.name,
            "protocol": pool.protocol,
            "balance_algo": pool.balance_algo,
        }
        p_tot_s.append((lbl, tot))
        p_ok_s.append((lbl, ok_cnt))
        p_down_s.append((lbl, down_cnt))
        p_drain_s.append((lbl, drain_cnt))
        p_maint_s.append((lbl, maint_cnt))
        p_ratio_s.append((lbl, ratio))

    _emit_family(lines, "openlb_pool_servers_total", "gauge", "Total backend servers configured in upstream pool", p_tot_s)
    _emit_family(lines, "openlb_pool_servers_healthy", "gauge", "Number of healthy UP backend servers in upstream pool", p_ok_s)
    _emit_family(lines, "openlb_pool_servers_down", "gauge", "Number of probe-failed DOWN backend servers in upstream pool", p_down_s)
    _emit_family(lines, "openlb_pool_servers_drain", "gauge", "Number of draining backend servers in upstream pool", p_drain_s)
    _emit_family(lines, "openlb_pool_servers_maint", "gauge", "Number of maintenance-disabled backend servers in upstream pool", p_maint_s)
    _emit_family(lines, "openlb_pool_health_ratio", "gauge", "Ratio of healthy backend servers in upstream pool (0.0 to 1.0)", p_ratio_s)

    # =========================================================================
    # 6. Backend Server Granular Health, Weight, Sessions & Check Latency
    # =========================================================================
    s_ready_s: List[Tuple[Dict[str, object], object]] = []
    s_up_s: List[Tuple[Dict[str, object], object]] = []
    s_weight_s: List[Tuple[Dict[str, object], object]] = []
    s_sess_s: List[Tuple[Dict[str, object], object]] = []
    s_dur_s: List[Tuple[Dict[str, object], object]] = []
    s_bak_s: List[Tuple[Dict[str, object], object]] = []

    for srv in servers:
        pool = pool_map.get(srv.pool_id)
        cl = cluster_map.get(pool.cluster_id) if pool else None
        if not pool or not cl:
            continue
        lbl = {
            "cluster": cl.name,
            "engine": cl.engine,
            "pool": pool.name,
            "server": srv.name,
            "endpoint": f"{srv.address}:{srv.port}",
        }
        s_ready_s.append((lbl, 1 if srv.state == "ready" else 0))
        s_up_s.append(
            (
                {**lbl, "state": srv.state, "runtime_status": srv.runtime_status or "UNKNOWN"},
                1 if _is_server_up(srv) else 0,
            )
        )
        s_weight_s.append((lbl, int(srv.weight or 0)))
        s_sess_s.append((lbl, int(srv.active_sessions or 0)))
        s_dur_s.append((lbl, int(srv.check_duration_ms or 0)))
        s_bak_s.append((lbl, 1 if srv.is_backup else 0))

    _emit_family(lines, "openlb_backend_server_ready", "gauge", "Backend server desired state (1=ready, 0=drain/maint)", s_ready_s)
    _emit_family(lines, "openlb_backend_server_up", "gauge", "Backend server live probed health status (1=UP, 0=DOWN/MAINT/DRAIN)", s_up_s)
    _emit_family(lines, "openlb_backend_server_weight", "gauge", "Configured traffic weight (0-256) of backend server", s_weight_s)
    _emit_family(lines, "openlb_backend_server_active_sessions", "gauge", "Current active sessions on backend server", s_sess_s)
    _emit_family(lines, "openlb_backend_server_check_duration_ms", "gauge", "Last health check response latency in milliseconds", s_dur_s)
    _emit_family(lines, "openlb_backend_server_is_backup", "gauge", "Whether backend server is configured as hot standby backup (1=backup)", s_bak_s)

    # =========================================================================
    # 7. SSL Certificate Expiration & Validity Metrics
    # =========================================================================
    cert_days_s: List[Tuple[Dict[str, object], object]] = []
    cert_exp_ts_s: List[Tuple[Dict[str, object], object]] = []
    cert_valid_s: List[Tuple[Dict[str, object], object]] = []
    cert_warn_s: List[Tuple[Dict[str, object], object]] = []

    for cert in certs:
        if not cert.not_after:
            continue
        exp = cert.not_after if cert.not_after.tzinfo else cert.not_after.replace(tzinfo=timezone.utc)
        days_left = round((exp - now).total_seconds() / 86400.0, 2)
        lbl = {"name": cert.name, "domains": cert.domains or "", "source": cert.source or "manual"}
        cert_days_s.append((lbl, days_left))
        cert_exp_ts_s.append((lbl, round(exp.timestamp(), 0)))
        cert_valid_s.append((lbl, 1 if days_left > 0 else 0))
        cert_warn_s.append((lbl, 1 if days_left <= 30 else 0))

    _emit_family(lines, "openlb_ssl_cert_days_remaining", "gauge", "Remaining days until SSL certificate expiration", cert_days_s)
    _emit_family(lines, "openlb_ssl_cert_not_after_timestamp_seconds", "gauge", "Unix timestamp when SSL certificate expires", cert_exp_ts_s)
    _emit_family(lines, "openlb_ssl_cert_valid", "gauge", "Whether SSL certificate is currently valid (1=valid, 0=expired)", cert_valid_s)
    _emit_family(lines, "openlb_ssl_cert_expiring_soon", "gauge", "Whether SSL certificate expires within 30 days (1=expiring/expired)", cert_warn_s)

    # =========================================================================
    # 8. Config Hot-Apply Releases, Audit Events & Notification Governance
    # =========================================================================
    rel_rows = (
        db.query(ConfigSnapshot.cluster_id, ConfigSnapshot.status, func.count(ConfigSnapshot.id))
        .group_by(ConfigSnapshot.cluster_id, ConfigSnapshot.status)
        .all()
    )
    rel_samples: List[Tuple[Dict[str, object], object]] = []
    for cid, st, cnt in rel_rows:
        cl = cluster_map.get(cid)
        if cl:
            rel_samples.append(({"cluster": cl.name, "engine": cl.engine, "status": st or "unknown"}, int(cnt)))
    _emit_family(lines, "openlb_config_releases_total", "counter", "Total configuration publish/hot-apply transactions by cluster and status", rel_samples)

    audit_all_rows = (
        db.query(AuditLog.status, func.count(AuditLog.id))
        .group_by(AuditLog.status)
        .all()
    )
    cutoff_24h = now - timedelta(hours=24)
    audit_24h_rows = (
        db.query(AuditLog.status, func.count(AuditLog.id))
        .filter(AuditLog.created_at >= cutoff_24h)
        .group_by(AuditLog.status)
        .all()
    )
    _emit_family(
        lines,
        "openlb_audit_events_total",
        "counter",
        "Total control plane audit events by execution status",
        [({"status": st or "unknown"}, int(cnt)) for st, cnt in audit_all_rows],
    )
    _emit_family(
        lines,
        "openlb_audit_events_last_24h",
        "gauge",
        "Control plane audit events recorded in the last 24 hours by status",
        [({"status": st or "unknown"}, int(cnt)) for st, cnt in audit_24h_rows],
    )

    enabled_channels = db.query(NotifyChannel).filter(NotifyChannel.enabled.is_(True)).count()
    _emit_family(
        lines,
        "openlb_notify_channels_enabled_total",
        "gauge",
        "Number of enabled outbound alert notification channels",
        [({}, int(enabled_channels))],
    )

    scrape_sec = round(time.monotonic() - t0, 5)
    _emit_family(
        lines,
        "openlb_scrape_duration_seconds",
        "gauge",
        "Time spent rendering OpenLB Prometheus metrics in seconds",
        [({}, scrape_sec)],
    )

    return "\n".join(lines) + "\n"
