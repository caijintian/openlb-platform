"""Port-level bandwidth, QPS, concurrency, and backend traffic share aggregation service."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Set

from sqlalchemy.orm import Session

from ..database import SessionLocal
from ..models import BackendServer, LBCluster, LBNode, ListenerRoute, PortMetricSample, UpstreamPool
from .ssh_service import probe_node, reconcile_cluster_ha_state

RANGE_MINUTES: Dict[str, int] = {
    "15m": 15,
    "1h": 60,
    "6h": 360,
    "24h": 1440,
}


def collect_all_port_metrics() -> int:
    """Background/manual collector that probes all registered LB nodes, reconciles HA VIP state, and prunes stale samples."""
    db = SessionLocal()
    try:
        node_ids = [n.id for n in db.query(LBNode.id).all()]
        cluster_ids = [c.id for c in db.query(LBCluster.id).all()]
        cutoff = datetime.now(timezone.utc) - timedelta(hours=48)
        db.query(PortMetricSample).filter(PortMetricSample.sampled_at < cutoff).delete(
            synchronize_session=False
        )
        db.commit()
    finally:
        db.close()

    if not node_ids:
        return 0

    def _run_probe(nid: int) -> None:
        local_db = SessionLocal()
        try:
            node = local_db.get(LBNode, nid)
            if node:
                probe_node(local_db, node)
        except Exception:
            pass
        finally:
            local_db.close()

    with ThreadPoolExecutor(max_workers=min(6, len(node_ids))) as pool:
        list(pool.map(_run_probe, node_ids))

    rec_db = SessionLocal()
    try:
        for cid in cluster_ids:
            reconcile_cluster_ha_state(rec_db, cid)
    finally:
        rec_db.close()

    return len(node_ids)


def _bucket_series(
    samples: List[PortMetricSample],
    start_dt: datetime,
    end_dt: datetime,
    buckets: int = 12,
) -> Dict[str, List]:
    """Bucket PortMetricSample rows into uniform time intervals for clean SVG charting."""
    span_sec = max((end_dt - start_dt).total_seconds(), 60.0)
    step = span_sec / buckets

    labels: List[str] = []
    in_buckets: List[List[float]] = [[] for _ in range(buckets)]
    out_buckets: List[List[float]] = [[] for _ in range(buckets)]
    qps_buckets: List[List[int]] = [[] for _ in range(buckets)]
    conns_buckets: List[List[int]] = [[] for _ in range(buckets)]
    load_buckets: List[List[int]] = [[] for _ in range(buckets)]

    local_tz = datetime.now().astimezone().tzinfo
    for i in range(buckets):
        ts = start_dt + timedelta(seconds=(i + 1) * step)
        labels.append(ts.astimezone(local_tz).strftime("%H:%M"))

    for s in samples:
        st = s.sampled_at
        if st is None:
            continue
        if st.tzinfo is None:
            st = st.replace(tzinfo=timezone.utc)
        idx = int((st - start_dt).total_seconds() / step)
        idx = max(0, min(buckets - 1, idx))
        in_buckets[idx].append(float(s.in_mbps or 0.0))
        out_buckets[idx].append(float(s.out_mbps or 0.0))
        qps_buckets[idx].append(int(s.qps or 0))
        conns_buckets[idx].append(int(s.active_conns or 0))
        load_buckets[idx].append(int(s.load_pct or 0))

    in_series = [round(sum(b) / len(b), 2) if b else 0.0 for b in in_buckets]
    out_series = [round(sum(b) / len(b), 2) if b else 0.0 for b in out_buckets]
    qps_series = [int(round(sum(b) / len(b))) if b else 0 for b in qps_buckets]
    conns_series = [int(round(sum(b) / len(b))) if b else 0 for b in conns_buckets]
    spark_series = [int(round(sum(b) / len(b))) if b else 0 for b in load_buckets]

    return {
        "labels": labels,
        "in_series": in_series,
        "out_series": out_series,
        "qps_series": qps_series,
        "conns_series": conns_series,
        "spark": spark_series,
    }


def query_port_metrics(
    db: Session,
    range_key: str = "1h",
    cluster_id: Optional[int] = None,
    allowed_cluster_ids: Optional[Set[int]] = None,
) -> Dict:
    """Aggregate listener-port bandwidth, QPS, concurrency, sparklines, and backend share."""
    minutes = RANGE_MINUTES.get(range_key, 60)
    now = datetime.now(timezone.utc)
    start_dt = now - timedelta(minutes=minutes)

    cl_q = db.query(LBCluster)
    if allowed_cluster_ids is not None:
        if not allowed_cluster_ids:
            clusters = []
            total_clusters = 0
        else:
            cl_q = cl_q.filter(LBCluster.id.in_(allowed_cluster_ids))
            total_clusters = cl_q.count()
            if cluster_id is not None:
                cl_q = cl_q.filter(LBCluster.id == cluster_id)
            clusters = cl_q.order_by(LBCluster.id.asc()).all()
    else:
        total_clusters = db.query(LBCluster).count()
        if cluster_id is not None:
            cl_q = cl_q.filter(LBCluster.id == cluster_id)
        clusters = cl_q.order_by(LBCluster.id.asc()).all()

    buckets = 12
    empty_labels = _bucket_series([], start_dt, now, buckets)["labels"]

    if not clusters:
        return {
            "range": range_key,
            "cluster_count": total_clusters,
            "time_labels": empty_labels,
            "summary": {
                "in_mbps": 0.0,
                "out_mbps": 0.0,
                "qps": 0,
                "active_conns": 0,
                "in_series": [0.0] * buckets,
                "out_series": [0.0] * buckets,
                "qps_series": [0] * buckets,
                "conns_series": [0] * buckets,
            },
            "ports": [],
            "instances": {},
        }

    cl_ids = [c.id for c in clusters]
    cl_map = {c.id: c for c in clusters}
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id.in_(cl_ids))
        .order_by(ListenerRoute.cluster_id.asc(), ListenerRoute.bind_port.asc())
        .all()
    )
    pools = db.query(UpstreamPool).filter(UpstreamPool.cluster_id.in_(cl_ids)).all()
    pool_map = {p.id: p for p in pools}
    servers = (
        db.query(BackendServer)
        .filter(BackendServer.pool_id.in_([p.id for p in pools]))
        .order_by(BackendServer.id.asc())
        .all()
        if pools
        else []
    )
    servers_by_pool: Dict[int, List[BackendServer]] = {}
    for srv in servers:
        servers_by_pool.setdefault(srv.pool_id, []).append(srv)

    samples = (
        db.query(PortMetricSample)
        .filter(
            PortMetricSample.cluster_id.in_(cl_ids),
            PortMetricSample.sampled_at >= start_dt,
        )
        .order_by(PortMetricSample.sampled_at.asc())
        .all()
    )
    samples_by_listener: Dict[int, List[PortMetricSample]] = {}
    for sp in samples:
        if sp.listener_id is not None:
            samples_by_listener.setdefault(sp.listener_id, []).append(sp)

    port_items: List[Dict] = []
    agg_in = [0.0] * buckets
    agg_out = [0.0] * buckets
    agg_qps = [0] * buckets
    agg_conns = [0] * buckets

    inst_map: Dict[int, Dict] = {}
    for cl in clusters:
        inst_in = round(sum(float(n.in_mbps or 0.0) for n in cl.nodes if n.role != "backup" or not any(x.role == "master" and x.status == "online" for x in cl.nodes)), 2)
        inst_out = round(sum(float(n.out_mbps or 0.0) for n in cl.nodes if n.role != "backup" or not any(x.role == "master" and x.status == "online" for x in cl.nodes)), 2)
        inst_qps = sum(int(n.req_rate or 0) for n in cl.nodes if n.role != "backup" or not any(x.role == "master" and x.status == "online" for x in cl.nodes))
        inst_conns = sum(int(n.active_conns or 0) for n in cl.nodes if n.role != "backup" or not any(x.role == "master" and x.status == "online" for x in cl.nodes))
        inst_map[cl.id] = {
            "in_mbps": inst_in,
            "out_mbps": inst_out,
            "qps": inst_qps,
            "active_conns": inst_conns,
            "spark": [0] * buckets,
        }

    for lr in listeners:
        cl = cl_map[lr.cluster_id]
        lr_samples = samples_by_listener.get(lr.id, [])
        series = _bucket_series(lr_samples, start_dt, now, buckets)
        latest = lr_samples[-1] if lr_samples else None

        in_mbps = round(float(latest.in_mbps), 2) if latest else 0.0
        out_mbps = round(float(latest.out_mbps), 2) if latest else 0.0
        qps = int(latest.qps) if latest else 0
        conns = int(latest.active_conns) if latest else 0
        err_5xx = int(latest.err_5xx) if latest else 0
        load_pct = int(latest.load_pct) if latest else 0

        for i in range(buckets):
            agg_in[i] = round(agg_in[i] + series["in_series"][i], 2)
            agg_out[i] = round(agg_out[i] + series["out_series"][i], 2)
            agg_qps[i] += series["qps_series"][i]
            agg_conns[i] += series["conns_series"][i]
            inst_map[cl.id]["spark"][i] = min(
                100, inst_map[cl.id]["spark"][i] + series["spark"][i]
            )

        bind_host = cl.vip_address if (cl.keepalived_enabled and cl.vip_address) else (
            cl.nodes[0].address if cl.nodes else lr.bind_address
        )
        endpoint = f"{bind_host}:{lr.bind_port}"

        # Build backend server share breakdown
        pool_servers = servers_by_pool.get(lr.default_pool_id or -1, [])
        active_servers = [s for s in pool_servers if s.state == "ready"]
        total_weight = sum(max(s.weight, 1) for s in active_servers) or 1
        total_srv_sess = sum(max(s.active_sessions, 0) for s in pool_servers)
        members = []
        for srv in pool_servers:
            if srv.state != "ready":
                share = 0
            elif total_srv_sess > 0:
                share = int(round((srv.active_sessions / total_srv_sess) * 100))
            else:
                share = int(round((max(srv.weight, 1) / total_weight) * 100))
            srv_bw = round(out_mbps * (share / 100.0), 2)
            members.append(
                {
                    "id": srv.id,
                    "name": f"{srv.name} ({srv.address}:{srv.port})",
                    "share": share,
                    "bw_mbps": srv_bw,
                    "conns": srv.active_sessions,
                    "rt_ms": srv.check_duration_ms,
                    "status": srv.runtime_status or srv.state.upper(),
                }
            )

        ok_rate = "100%" if err_5xx == 0 else f"{max(0.0, 100.0 - min(99.9, err_5xx * 0.05)):.2f}%"
        port_items.append(
            {
                "key": f"lr-{lr.id}",
                "listener_id": lr.id,
                "cluster_id": cl.id,
                "cluster_name": cl.name,
                "engine": "HAProxy" if cl.engine == "haproxy" else "Nginx",
                "group": cl.environment or "",
                "listener_name": lr.name,
                "protocol": lr.protocol.upper(),
                "endpoint": endpoint,
                "in_mbps": in_mbps,
                "out_mbps": out_mbps,
                "qps": qps,
                "active_conns": conns,
                "ok_rate": ok_rate,
                "err_5xx": err_5xx,
                "load_pct": load_pct,
                "spark": series["spark"],
                "in_series": series["in_series"],
                "out_series": series["out_series"],
                "qps_series": series["qps_series"],
                "conns_series": series["conns_series"],
                "members": members,
            }
        )

    total_in = round(sum(p["in_mbps"] for p in port_items), 2)
    total_out = round(sum(p["out_mbps"] for p in port_items), 2)
    total_qps = sum(p["qps"] for p in port_items)
    total_conns = sum(p["active_conns"] for p in port_items)

    # If listeners exist with 0 samples yet, fall back to live node counters
    if total_in == 0 and total_out == 0 and total_conns == 0:
        total_in = round(sum(v["in_mbps"] for v in inst_map.values()), 2)
        total_out = round(sum(v["out_mbps"] for v in inst_map.values()), 2)
        total_qps = sum(v["qps"] for v in inst_map.values())
        total_conns = sum(v["active_conns"] for v in inst_map.values())

    return {
        "range": range_key,
        "cluster_count": total_clusters,
        "time_labels": empty_labels,
        "summary": {
            "in_mbps": total_in,
            "out_mbps": total_out,
            "qps": total_qps,
            "active_conns": total_conns,
            "in_series": agg_in,
            "out_series": agg_out,
            "qps_series": agg_qps,
            "conns_series": agg_conns,
        },
        "ports": port_items,
        "instances": {str(k): v for k, v in inst_map.items()},
    }
