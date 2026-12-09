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
from app.security import get_client_ip, get_current_user, require_roles
from app.services.audit_service import write_audit
from app.services.crypto_service import crypto_service
from app.services.renderer_service import (
    parse_existing_haproxy_cfg,
    parse_existing_nginx_conf,
    render_keepalived_config,
)
from app.services.ssh_service import probe_node, tail_node_logs

router = APIRouter(prefix="/api/clusters", tags=["clusters"])


def _serialize_node(n: LBNode) -> dict:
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
        "engine_version": n.engine_version,
        "service_active": n.service_active,
        "vip_holder": n.vip_holder,
        "config_sha256": n.config_sha256[:12] if n.config_sha256 else "",
        "drift_detected": n.drift_detected,
        "drift_remote_content": n.drift_remote_content,
        "active_conns": n.active_conns,
        "req_rate": n.req_rate,
        "err_5xx_count": n.err_5xx_count,
        "last_error": n.last_error,
        "last_checked_at": n.last_checked_at.isoformat() if n.last_checked_at else None,
    }


def _serialize_cluster(c: LBCluster) -> dict:
    nodes = [_serialize_node(n) for n in c.nodes]
    online_nodes = sum(1 for n in c.nodes if n.status == "online")
    drift_nodes = sum(1 for n in c.nodes if n.drift_detected)
    vip_node = next((n.name for n in c.nodes if n.vip_holder), "")
    return {
        "id": c.id,
        "name": c.name,
        "engine": c.engine,
        "environment": c.environment,
        "description": c.description,
        "keepalived_enabled": c.keepalived_enabled,
        "vip_address": c.vip_address,
        "vip_cidr": c.vip_cidr,
        "vrrp_router_id": c.vrrp_router_id,
        "vrrp_interface": c.vrrp_interface,
        "vip_holder_node": vip_node,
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
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    q = db.query(LBCluster)
    if engine:
        q = q.filter(LBCluster.engine == engine)
    clusters = q.order_by(LBCluster.id.asc()).all()
    return [_serialize_cluster(c) for c in clusters]


@router.post("", status_code=201)
def create_cluster(
    payload: ClusterCreate,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(LBCluster).filter(LBCluster.name == name).first():
        raise HTTPException(status_code=409, detail="Cluster name already exists")
    cl = LBCluster(
        name=name,
        engine=payload.engine,
        environment=payload.environment,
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
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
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
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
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
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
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
    write_audit(db, current_user.username, "node.create", f"node:{node.name}", f"{node.address}:{node.ssh_port}", "success", get_client_ip(request))
    return _serialize_node(node)


@router.put("/nodes/{node_id}")
def update_node(
    node_id: int,
    payload: NodeUpdate,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    node = db.get(LBNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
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
    write_audit(db, current_user.username, "node.update", f"node:{node.name}", node.address, "success", get_client_ip(request))
    return _serialize_node(node)


@router.delete("/nodes/{node_id}")
def delete_node(
    node_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    node = db.get(LBNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    label = f"{node.name}({node.address})"
    db.delete(node)
    db.commit()
    write_audit(db, current_user.username, "node.delete", f"node:{label}", "", "success", get_client_ip(request))
    return {"message": "Node removed"}


@router.post("/{cluster_id}/probe")
def probe_cluster_nodes(
    cluster_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")
    node_ids = [n.id for n in cl.nodes]
    if not node_ids:
        return {"results": []}

    def _run(nid: int) -> dict:
        local_db = SessionLocal()
        try:
            n = local_db.get(LBNode, nid)
            if not n:
                return {"id": nid, "status": "missing"}
            return probe_node(local_db, n)
        finally:
            local_db.close()

    with ThreadPoolExecutor(max_workers=min(8, len(node_ids))) as pool:
        results = list(pool.map(_run, node_ids))

    write_audit(db, current_user.username, "cluster.probe", f"cluster:{cl.name}", f"nodes={len(results)}", "success", get_client_ip(request))
    return {"results": results}


@router.get("/{cluster_id}/topology")
def get_cluster_topology(
    cluster_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return full traffic graph: VIP/Cluster -> Nodes -> Listeners -> Pools -> Backend Servers."""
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
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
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
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    """Reverse-parse existing haproxy.cfg or nginx.conf into structured OpenLB pools, servers, and listeners."""
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")

    created_pools = 0
    created_servers = 0
    created_listeners = 0

    if cl.engine == "haproxy":
        parsed = parse_existing_haproxy_cfg(payload.raw_config)
        pool_name_map = {}
        for be in parsed["backends"]:
            pool = UpstreamPool(
                cluster_id=cl.id,
                name=be["name"],
                protocol=be["protocol"],
                balance_algo=be["balance"] if be["balance"] in ("roundrobin", "leastconn", "source", "uri") else "roundrobin",
                health_check_type="tcp" if be["protocol"] == "tcp" else "http",
            )
            db.add(pool)
            db.flush()
            pool_name_map[be["name"]] = pool.id
            created_pools += 1
            for srv in be["servers"]:
                db.add(
                    BackendServer(
                        pool_id=pool.id,
                        name=srv["name"],
                        address=srv["address"],
                        port=srv["port"],
                        weight=srv["weight"],
                        state=srv["state"],
                        is_backup=srv["is_backup"],
                    )
                )
                created_servers += 1
        for fe in parsed["frontends"]:
            db.add(
                ListenerRoute(
                    cluster_id=cl.id,
                    name=fe["name"],
                    protocol=fe["protocol"],
                    bind_port=fe["bind_port"],
                    default_pool_id=pool_name_map.get(fe["default_backend"]),
                )
            )
            created_listeners += 1
    else:
        parsed = parse_existing_nginx_conf(payload.raw_config)
        up_name_map = {}
        for up in parsed["upstreams"]:
            pool = UpstreamPool(
                cluster_id=cl.id,
                name=up["name"],
                protocol="http",
                balance_algo=up["balance"],
            )
            db.add(pool)
            db.flush()
            up_name_map[up["name"]] = pool.id
            created_pools += 1
            for srv in up["servers"]:
                db.add(
                    BackendServer(
                        pool_id=pool.id,
                        name=srv["name"],
                        address=srv["address"],
                        port=srv["port"],
                        weight=srv["weight"],
                        state=srv["state"],
                        is_backup=srv["is_backup"],
                    )
                )
                created_servers += 1
        for site in parsed["servers"]:
            db.add(
                ListenerRoute(
                    cluster_id=cl.id,
                    name=site["name"],
                    protocol=site["protocol"],
                    bind_port=site["bind_port"],
                    domains=site["domains"],
                    default_pool_id=up_name_map.get(site["upstream"]),
                )
            )
            created_listeners += 1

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
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    node = db.get(LBNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    return tail_node_logs(db, node, log_type=log_type, status_filter=status_filter, lines=lines)
