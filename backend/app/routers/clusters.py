"""Cluster, LB node onboarding, live probe, Keepalived VIP view, topology tree, and remote log tailing routes."""

from concurrent.futures import ThreadPoolExecutor
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from app.database import SessionLocal, get_db
from app.models import (
    BackendServer,
    ConfigSnapshot,
    Credential,
    LBCluster,
    LBNode,
    ListenerRoute,
    UpstreamPool,
    User,
)
from app.schemas import ClusterCreate, ClusterUpdate, NodeCreate, NodeUpdate, ParseImportRequest
from app.security import (
    check_cluster_scope,
    get_allowed_cluster_ids,
    get_client_ip,
    require_permissions,
)
from app.services.audit_service import write_audit
from app.services.crypto_service import crypto_service
from app.services.renderer_service import render_keepalived_config
from app.services.ssh_service import (
    format_clean_engine_version,
    probe_node,
    reconcile_cluster_ha_state,
    sync_discovered_routing,
    tail_node_logs,
)

router = APIRouter(prefix="/api/clusters", tags=["clusters"])


def _serialize_node(n: LBNode, engine: str = "") -> dict:
    raw_ver = (n.engine_version or "").strip()
    clean_ver = "未安装" if raw_ver == "未安装" else format_clean_engine_version(engine, raw_ver)
    return {
        "id": n.id,
        "cluster_id": n.cluster_id,
        "name": n.name,
        "address": n.address,
        "ssh_port": n.ssh_port,
        "ssh_user": n.ssh_user,
        "auth_method": n.auth_method,
        "has_secret": bool(n.password_enc or n.private_key_enc or n.credential_id),
        "credential_id": n.credential_id,
        "role": n.role,
        "vrrp_priority": n.vrrp_priority,
        "config_path": n.config_path,
        "snippets_dir": n.snippets_dir,
        "admin_socket": n.admin_socket,
        "stub_status_url": n.stub_status_url,
        "status": n.status,
        "engine_version": clean_ver,
        "service_active": n.service_active,
        "vip_holder": n.vip_holder,
        "config_sha256": n.config_sha256[:12] if n.config_sha256 else "",
        "drift_detected": n.drift_detected,
        "drift_remote_content": n.drift_remote_content,
        "active_conns": n.active_conns,
        "req_rate": n.req_rate,
        "err_5xx_count": n.err_5xx_count,
        "in_mbps": round(float(n.in_mbps or 0.0), 2),
        "out_mbps": round(float(n.out_mbps or 0.0), 2),
        "last_error": n.last_error,
        "last_checked_at": n.last_checked_at.isoformat() if n.last_checked_at else None,
    }


def _serialize_cluster(c: LBCluster) -> dict:
    nodes = [_serialize_node(n, c.engine) for n in c.nodes]
    online_nodes = sum(1 for n in c.nodes if n.status == "online")
    drift_nodes = sum(1 for n in c.nodes if n.drift_detected)
    vip_holder_obj = next((n for n in c.nodes if n.vip_holder), None)
    vip_node = vip_holder_obj.name if vip_holder_obj else ""
    max_prio = max((int(n.vrrp_priority or 0) for n in c.nodes), default=0)
    vip_failover_active = bool(
        c.keepalived_enabled
        and c.vip_address
        and vip_holder_obj is not None
        and len(c.nodes) > 1
        and int(vip_holder_obj.vrrp_priority or 0) < max_prio
    )
    detected_engine_version = next(
        (
            nd["engine_version"]
            for nd in sorted(nodes, key=lambda x: 0 if x["status"] == "online" else 1)
            if nd["engine_version"] and nd["engine_version"] != "未安装"
        ),
        "",
    )
    return {
        "id": c.id,
        "name": c.name,
        "engine": c.engine,
        "detected_engine_version": detected_engine_version,
        "environment": c.environment,
        "description": c.description,
        "keepalived_enabled": c.keepalived_enabled,
        "vip_address": c.vip_address,
        "vip_cidr": c.vip_cidr,
        "vrrp_router_id": c.vrrp_router_id,
        "vrrp_interface": c.vrrp_interface,
        "vip_holder_node": vip_node,
        "vip_failover_active": vip_failover_active,
        "global_custom_snippet": c.global_custom_snippet,
        "config_version": c.config_version,
        "node_count": len(nodes),
        "online_node_count": online_nodes,
        "drift_node_count": drift_nodes,
        "pool_count": len(c.pools),
        "listener_count": len(c.listeners),
        "nodes": nodes,
        "created_at": c.created_at.isoformat() if c.created_at else None,
    }


@router.get("")
def list_clusters(
    engine: Optional[str] = Query(default=None),
    current_user: User = Depends(require_permissions("lb:view", "monitor:view")),
    db: Session = Depends(get_db),
):
    q = db.query(LBCluster)
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if allowed_ids is not None:
        if not allowed_ids:
            return []
        q = q.filter(LBCluster.id.in_(allowed_ids))
    if engine:
        q = q.filter(LBCluster.engine == engine)
    clusters = q.order_by(LBCluster.id.asc()).all()
    return [_serialize_cluster(c) for c in clusters]


@router.post("", status_code=201)
def create_cluster(
    payload: ClusterCreate,
    request: Request,
    current_user: User = Depends(require_permissions("lb:create")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(LBCluster).filter(LBCluster.name == name).first():
        raise HTTPException(status_code=409, detail="Cluster name already exists")
    cl = LBCluster(
        name=name,
        engine=payload.engine,
        environment=payload.environment.strip(),
        description=payload.description.strip(),
        keepalived_enabled=payload.keepalived_enabled,
        vip_address=payload.vip_address.strip(),
        vip_cidr=payload.vip_cidr,
        vrrp_router_id=payload.vrrp_router_id,
        vrrp_interface=payload.vrrp_interface.strip() or "eth0",
        vrrp_auth_pass_enc=crypto_service.encrypt(payload.vrrp_auth_pass) if payload.vrrp_auth_pass else None,
        global_custom_snippet=payload.global_custom_snippet,
    )
    db.add(cl)
    db.commit()
    db.refresh(cl)
    write_audit(db, current_user.username, "cluster.create", f"cluster:{cl.name}", f"engine={cl.engine}", "success", get_client_ip(request))
    return _serialize_cluster(cl)


@router.put("/{cluster_id}")
def update_cluster(
    cluster_id: int,
    payload: ClusterUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("lb:create")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    for field in (
        "environment",
        "description",
        "keepalived_enabled",
        "vip_address",
        "vip_cidr",
        "vrrp_router_id",
        "vrrp_interface",
        "global_custom_snippet",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(cl, field, val.strip() if isinstance(val, str) and field != "global_custom_snippet" else val)
    if payload.name is not None:
        cl.name = payload.name.strip()
    if payload.vrrp_auth_pass:
        cl.vrrp_auth_pass_enc = crypto_service.encrypt(payload.vrrp_auth_pass)
    db.commit()
    db.refresh(cl)
    write_audit(db, current_user.username, "cluster.update", f"cluster:{cl.name}", "", "success", get_client_ip(request))
    return _serialize_cluster(cl)


@router.delete("/{cluster_id}")
def delete_cluster(
    cluster_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("lb:delete")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    name = cl.name
    db.delete(cl)
    db.commit()
    write_audit(db, current_user.username, "cluster.delete", f"cluster:{name}", "", "success", get_client_ip(request))
    return {"message": "Cluster deleted"}


@router.post("/nodes", status_code=201)
def create_node(
    payload: NodeCreate,
    request: Request,
    current_user: User = Depends(require_permissions("node:manage")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, payload.cluster_id)
    cl = db.get(LBCluster, payload.cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    if payload.credential_id and not db.get(Credential, payload.credential_id):
        raise HTTPException(status_code=404, detail="Credential not found")

    default_cfg = "/etc/haproxy/haproxy.cfg" if cl.engine == "haproxy" else "/etc/nginx/conf.d/openlb_routes.conf"
    node = LBNode(
        cluster_id=cl.id,
        name=payload.name.strip(),
        address=payload.address.strip(),
        ssh_port=payload.ssh_port,
        ssh_user=payload.ssh_user.strip() or "root",
        auth_method=payload.auth_method,
        password_enc=crypto_service.encrypt(payload.password) if payload.password else None,
        private_key_enc=crypto_service.encrypt(payload.private_key) if payload.private_key else None,
        credential_id=payload.credential_id,
        role=payload.role,
        vrrp_priority=payload.vrrp_priority,
        config_path=payload.config_path.strip() or default_cfg,
        snippets_dir=payload.snippets_dir.strip() or "/etc/nginx/conf.d",
        admin_socket=payload.admin_socket.strip() or "/run/haproxy/admin.sock",
        stub_status_url=payload.stub_status_url.strip() or "http://127.0.0.1/nginx_status",
        dataplane_api_url=payload.dataplane_api_url.strip(),
    )
    db.add(node)
    db.commit()
    db.refresh(node)
    # Automatically probe newly onboarded node to detect Keepalived VIP, runtime status, and existing listeners/pools
    try:
        probe_node(db, node)
        db.refresh(node)
    except Exception:
        pass
    write_audit(db, current_user.username, "node.create", f"node:{node.name}", f"{node.address}:{node.ssh_port}", "success", get_client_ip(request))
    cl_engine = db.get(LBCluster, node.cluster_id).engine if db.get(LBCluster, node.cluster_id) else ""
    return _serialize_node(node, cl_engine)


@router.put("/nodes/{node_id}")
def update_node(
    node_id: int,
    payload: NodeUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("node:manage")),
    db: Session = Depends(get_db),
):
    node = db.get(LBNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    check_cluster_scope(db, current_user, node.cluster_id)
    for field in (
        "name",
        "address",
        "ssh_port",
        "ssh_user",
        "auth_method",
        "role",
        "vrrp_priority",
        "config_path",
        "snippets_dir",
        "admin_socket",
        "stub_status_url",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(node, field, val.strip() if isinstance(val, str) else val)
    if payload.password:
        node.password_enc = crypto_service.encrypt(payload.password)
    if payload.private_key:
        node.private_key_enc = crypto_service.encrypt(payload.private_key)
    if "credential_id" in payload.model_fields_set:
        node.credential_id = payload.credential_id or None
    db.commit()
    db.refresh(node)
    try:
        probe_node(db, node)
        db.refresh(node)
    except Exception:
        pass
    write_audit(db, current_user.username, "node.update", f"node:{node.name}", node.address, "success", get_client_ip(request))
    cl_engine = db.get(LBCluster, node.cluster_id).engine if db.get(LBCluster, node.cluster_id) else ""
    return _serialize_node(node, cl_engine)


@router.delete("/nodes/{node_id}")
def delete_node(
    node_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("node:manage")),
    db: Session = Depends(get_db),
):
    node = db.get(LBNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    cid = node.cluster_id
    check_cluster_scope(db, current_user, cid)
    label = f"{node.name}({node.address})"
    db.delete(node)
    db.commit()
    reconcile_cluster_ha_state(db, cid)
    write_audit(db, current_user.username, "node.delete", f"node:{label}", "", "success", get_client_ip(request))
    return {"message": "Node removed"}


@router.post("/{cluster_id}/probe")
def probe_cluster_nodes(
    cluster_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("node:manage")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    node_ids = [n.id for n in cl.nodes]
    if not node_ids:
        return {"results": []}

    # Probe first node sequentially if cluster has no VIP or no listeners yet to safely auto-discover baseline
    results = []
    first_id, rest_ids = node_ids[0], node_ids[1:]
    first_db = SessionLocal()
    try:
        fn = first_db.get(LBNode, first_id)
        if fn:
            results.append(probe_node(first_db, fn))
    finally:
        first_db.close()

    if rest_ids:
        def _run(nid: int) -> dict:
            local_db = SessionLocal()
            try:
                n = local_db.get(LBNode, nid)
                if not n:
                    return {"id": nid, "status": "missing"}
                return probe_node(local_db, n)
            finally:
                local_db.close()

        with ThreadPoolExecutor(max_workers=min(8, len(rest_ids))) as pool:
            results.extend(list(pool.map(_run, rest_ids)))

    rec_db = SessionLocal()
    try:
        reconcile_cluster_ha_state(rec_db, cluster_id)
    finally:
        rec_db.close()
    db.expire_all()

    write_audit(db, current_user.username, "cluster.probe", f"cluster:{cl.name}", f"nodes={len(results)}", "success", get_client_ip(request))
    return {"results": results}


@router.post("/{cluster_id}/sync-remote")
def sync_cluster_from_remote_nodes(
    cluster_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("node:manage")),
    db: Session = Depends(get_db),
):
    """Pull remote Keepalived VIP + HAProxy/Nginx configs over SSH and sync listeners/pools into OpenLB."""
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    if not cl.nodes:
        raise HTTPException(status_code=400, detail="当前实例尚未接入计算节点，请先在节点页接入节点")

    # Prefer master / online node first
    ordered_nodes = sorted(
        cl.nodes,
        key=lambda n: (0 if n.vip_holder else 1, 0 if n.role == "master" else 1, n.id),
    )
    agg = {"created_pools": 0, "created_servers": 0, "created_listeners": 0}
    synced_from = ""
    last_err = ""
    for idx, nd in enumerate(ordered_nodes):
        res = probe_node(db, nd, force_sync_routing=(idx == 0 or not synced_from))
        if res.get("status") != "offline":
            if not synced_from:
                synced_from = nd.name
            s = res.get("synced") or {}
            agg["created_pools"] += int(s.get("created_pools", 0))
            agg["created_servers"] += int(s.get("created_servers", 0))
            agg["created_listeners"] += int(s.get("created_listeners", 0))
        else:
            last_err = res.get("error", "")

    if not synced_from:
        raise HTTPException(status_code=502, detail=f"无法通过 SSH 连接实例节点：{last_err or '节点离线'}")

    reconcile_cluster_ha_state(db, cluster_id)
    db.refresh(cl)
    write_audit(
        db,
        current_user.username,
        "cluster.sync_remote",
        f"cluster:{cl.name}",
        f"from={synced_from},vip={cl.vip_address},pools={agg['created_pools']},listeners={agg['created_listeners']}",
        "success",
        get_client_ip(request),
    )
    return {
        "synced_from": synced_from,
        "vip_address": cl.vip_address,
        "vip_cidr": cl.vip_cidr,
        "keepalived_enabled": cl.keepalived_enabled,
        **agg,
    }


@router.get("/{cluster_id}/topology")
def get_cluster_topology(
    cluster_id: int,
    current_user: User = Depends(require_permissions("lb:view", "monitor:view")),
    db: Session = Depends(get_db),
):
    """Return full traffic graph: VIP/Cluster -> Nodes -> Listeners -> Pools -> Backend Servers."""
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")

    pools = db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cl.id).order_by(UpstreamPool.id.asc()).all()
    listeners = db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cl.id).order_by(ListenerRoute.id.asc()).all()

    pool_list = []
    for p in pools:
        servers = db.query(BackendServer).filter(BackendServer.pool_id == p.id).order_by(BackendServer.id.asc()).all()
        pool_list.append(
            {
                "id": p.id,
                "name": p.name,
                "protocol": p.protocol,
                "balance_algo": p.balance_algo,
                "health_check_type": p.health_check_type,
                "health_check_uri": p.health_check_uri,
                "servers": [
                    {
                        "id": s.id,
                        "name": s.name,
                        "address": s.address,
                        "port": s.port,
                        "weight": s.weight,
                        "state": s.state,
                        "is_backup": s.is_backup,
                        "runtime_status": s.runtime_status,
                        "active_sessions": s.active_sessions,
                        "check_duration_ms": s.check_duration_ms,
                        "last_check_reason": s.last_check_reason,
                    }
                    for s in servers
                ],
            }
        )

    return {
        "cluster": _serialize_cluster(cl),
        "listeners": [
            {
                "id": lr.id,
                "name": lr.name,
                "protocol": lr.protocol,
                "bind_address": lr.bind_address,
                "bind_port": lr.bind_port,
                "domains": lr.domains,
                "path_prefix": lr.path_prefix,
                "default_pool_id": lr.default_pool_id,
                "certificate_id": lr.certificate_id,
                "rate_limit_rps": lr.rate_limit_rps,
                "websocket_enabled": lr.websocket_enabled,
                "enabled": lr.enabled,
            }
            for lr in listeners
        ],
        "pools": pool_list,
    }


@router.get("/{cluster_id}/keepalived-preview")
def preview_keepalived(
    cluster_id: int,
    current_user: User = Depends(require_permissions("lb:view")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    vrrp_pass = crypto_service.decrypt(cl.vrrp_auth_pass_enc) or "openlb88"
    return {
        "master": render_keepalived_config(cl, "master", 110, vrrp_pass),
        "backup": render_keepalived_config(cl, "backup", 90, vrrp_pass),
    }


@router.post("/{cluster_id}/import-config")
def import_legacy_config(
    cluster_id: int,
    payload: ParseImportRequest,
    request: Request,
    current_user: User = Depends(require_permissions("lb:create")),
    db: Session = Depends(get_db),
):
    """Reverse-parse existing haproxy.cfg or nginx.conf into structured OpenLB pools, servers, and listeners."""
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")

    stats = sync_discovered_routing(db, cl, payload.raw_config)
    created_pools = stats["created_pools"]
    created_servers = stats["created_servers"]
    created_listeners = stats["created_listeners"]

    db.add(
        ConfigSnapshot(
            cluster_id=cl.id,
            version=cl.config_version,
            engine=cl.engine,
            rendered_config=payload.raw_config,
            status="imported",
            publish_log=f"Imported pools={created_pools}, servers={created_servers}, listeners={created_listeners}",
            triggered_by=current_user.username,
        )
    )
    db.commit()
    write_audit(
        db,
        current_user.username,
        "cluster.import_config",
        f"cluster:{cl.name}",
        f"pools={created_pools},servers={created_servers},listeners={created_listeners}",
        "success",
        get_client_ip(request),
    )
    return {
        "created_pools": created_pools,
        "created_servers": created_servers,
        "created_listeners": created_listeners,
    }


@router.get("/nodes/{node_id}/logs")
def get_node_logs(
    node_id: int,
    log_type: str = Query(default="access", pattern="^(access|error)$"),
    status_filter: str = Query(default=""),
    lines: int = Query(default=80, ge=10, le=500),
    current_user: User = Depends(require_permissions("node:manage", "monitor:view", "lb:view")),
    db: Session = Depends(get_db),
):
    node = db.get(LBNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    check_cluster_scope(db, current_user, node.cluster_id)
    return tail_node_logs(db, node, log_type=log_type, status_filter=status_filter, lines=lines)
