"""L4/L7 Listeners, Upstream Pools, Backend Servers, and zero-downtime Runtime Drain/Weight routes."""

from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import BackendServer, LBCluster, ListenerRoute, UpstreamPool, User
from app.schemas import (
    BackendRuntimeAction,
    BackendServerCreate,
    ListenerCreate,
    ListenerUpdate,
    PoolCreate,
    PoolUpdate,
)
from app.security import (
    check_cluster_scope,
    get_allowed_cluster_ids,
    get_client_ip,
    require_permissions,
)
from app.services.audit_service import write_audit
from app.services.ssh_service import hot_apply_cluster_config, runtime_set_server_state

router = APIRouter(prefix="/api/routing", tags=["routing"])


def _serialize_pool(p: UpstreamPool) -> dict:
    return {
        "id": p.id,
        "cluster_id": p.cluster_id,
        "name": p.name,
        "protocol": p.protocol,
        "balance_algo": p.balance_algo,
        "health_check_type": p.health_check_type,
        "health_check_uri": p.health_check_uri,
        "health_check_interval": p.health_check_interval,
        "health_check_fall": p.health_check_fall,
        "health_check_rise": p.health_check_rise,
        "keepalive_conns": p.keepalive_conns,
        "extra_options": p.extra_options,
        "servers": [
            {
                "id": s.id,
                "pool_id": s.pool_id,
                "name": s.name,
                "address": s.address,
                "port": s.port,
                "weight": s.weight,
                "maxconn": s.maxconn,
                "state": s.state,
                "is_backup": s.is_backup,
                "check_enabled": s.check_enabled,
                "runtime_status": s.runtime_status,
                "active_sessions": s.active_sessions,
                "check_duration_ms": s.check_duration_ms,
                "last_check_reason": s.last_check_reason,
            }
            for s in sorted(p.servers, key=lambda x: x.id)
        ],
    }


def _serialize_listener(lr: ListenerRoute) -> dict:
    return {
        "id": lr.id,
        "cluster_id": lr.cluster_id,
        "name": lr.name,
        "protocol": lr.protocol,
        "bind_address": lr.bind_address,
        "bind_port": lr.bind_port,
        "domains": lr.domains,
        "path_prefix": lr.path_prefix,
        "acl_rules": lr.acl_rules,
        "default_pool_id": lr.default_pool_id,
        "certificate_id": lr.certificate_id,
        "ssl_redirect": lr.ssl_redirect,
        "http2_enabled": lr.http2_enabled,
        "websocket_enabled": lr.websocket_enabled,
        "proxy_protocol": lr.proxy_protocol,
        "rate_limit_rps": lr.rate_limit_rps,
        "ip_whitelist": lr.ip_whitelist,
        "ip_blacklist": lr.ip_blacklist,
        "custom_directives": lr.custom_directives,
        "enabled": lr.enabled,
    }


@router.get("/pools")
def list_pools(
    cluster_id: Optional[int] = Query(default=None),
    current_user: User = Depends(require_permissions("pool:view", "lb:view", "listener:view")),
    db: Session = Depends(get_db),
):
    q = db.query(UpstreamPool)
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
        q = q.filter(UpstreamPool.cluster_id == cluster_id)
    elif allowed_ids is not None:
        if not allowed_ids:
            return []
        q = q.filter(UpstreamPool.cluster_id.in_(allowed_ids))
    return [_serialize_pool(p) for p in q.order_by(UpstreamPool.id.asc()).all()]


@router.post("/pools", status_code=201)
def create_pool(
    payload: PoolCreate,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, payload.cluster_id)
    if not db.get(LBCluster, payload.cluster_id):
        raise HTTPException(status_code=404, detail="Cluster not found")
    pool = UpstreamPool(
        cluster_id=payload.cluster_id,
        name=payload.name.strip(),
        protocol=payload.protocol,
        balance_algo=payload.balance_algo,
        health_check_type=payload.health_check_type,
        health_check_uri=payload.health_check_uri.strip() or "/",
        health_check_interval=payload.health_check_interval,
        health_check_fall=payload.health_check_fall,
        health_check_rise=payload.health_check_rise,
        keepalive_conns=payload.keepalive_conns,
        extra_options=payload.extra_options,
    )
    db.add(pool)
    db.commit()
    db.refresh(pool)
    write_audit(db, current_user.username, "pool.create", f"pool:{pool.name}", f"cluster={pool.cluster_id}", "success", get_client_ip(request))
    return _serialize_pool(pool)


@router.put("/pools/{pool_id}")
def update_pool(
    pool_id: int,
    payload: PoolUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    pool = db.get(UpstreamPool, pool_id)
    if not pool:
        raise HTTPException(status_code=404, detail="Pool not found")
    check_cluster_scope(db, current_user, pool.cluster_id)
    for field in (
        "name",
        "protocol",
        "balance_algo",
        "health_check_type",
        "health_check_uri",
        "health_check_interval",
        "health_check_fall",
        "health_check_rise",
        "keepalive_conns",
        "extra_options",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(pool, field, val.strip() if isinstance(val, str) and field != "extra_options" else val)
    pool.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(pool)
    cluster = db.get(LBCluster, pool.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"更新服务器组 {pool.name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "pool.update", f"pool:{pool.name}", "", "success", get_client_ip(request))
    out = _serialize_pool(pool)
    out["apply_result"] = apply_result
    return out


@router.delete("/pools/{pool_id}")
def delete_pool(
    pool_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    pool = db.get(UpstreamPool, pool_id)
    if not pool:
        raise HTTPException(status_code=404, detail="Pool not found")
    check_cluster_scope(db, current_user, pool.cluster_id)
    db.query(ListenerRoute).filter(ListenerRoute.default_pool_id == pool_id).update(
        {ListenerRoute.default_pool_id: None}, synchronize_session=False
    )
    name = pool.name
    cluster_id = pool.cluster_id
    db.delete(pool)
    db.commit()
    cluster = db.get(LBCluster, cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"删除服务器组 {name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "pool.delete", f"pool:{name}", "", "success", get_client_ip(request))
    return {"message": "Pool deleted", "apply_result": apply_result}


@router.post("/servers", status_code=201)
def add_backend_server(
    payload: BackendServerCreate,
    request: Request,
    current_user: User = Depends(require_permissions("pool:member")),
    db: Session = Depends(get_db),
):
    pool = db.get(UpstreamPool, payload.pool_id)
    if not pool:
        raise HTTPException(status_code=404, detail="Pool not found")
    check_cluster_scope(db, current_user, pool.cluster_id)
    srv = BackendServer(
        pool_id=pool.id,
        name=payload.name.strip(),
        address=payload.address.strip(),
        port=payload.port,
        weight=payload.weight,
        maxconn=payload.maxconn,
        state=payload.state,
        is_backup=payload.is_backup,
        check_enabled=payload.check_enabled,
        runtime_status="UP" if payload.state == "ready" else payload.state.upper(),
    )
    db.add(srv)
    db.commit()
    db.refresh(srv)
    cluster = db.get(LBCluster, pool.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"添加后端成员 {srv.name}")
        if cluster
        else None
    )
    write_audit(
        db,
        current_user.username,
        "server.create",
        f"server:{srv.name}",
        f"{srv.address}:{srv.port} weight={srv.weight}",
        "success",
        get_client_ip(request),
    )
    return {
        "id": srv.id,
        "name": srv.name,
        "address": srv.address,
        "port": srv.port,
        "state": srv.state,
        "weight": srv.weight,
        "apply_result": apply_result,
    }


@router.post("/servers/{server_id}/runtime")
def control_backend_runtime(
    server_id: int,
    payload: BackendRuntimeAction,
    request: Request,
    current_user: User = Depends(require_permissions("pool:traffic")),
    db: Session = Depends(get_db),
):
    """Switch backend server state (ready/drain/maint) or adjust weight live without process disruption."""
    srv = db.get(BackendServer, server_id)
    if not srv:
        raise HTTPException(status_code=404, detail="Backend server not found")
    pool = db.get(UpstreamPool, srv.pool_id)
    cluster = db.get(LBCluster, pool.cluster_id) if pool else None
    if not pool or not cluster:
        raise HTTPException(status_code=404, detail="Parent pool or cluster missing")
    check_cluster_scope(db, current_user, cluster.id)

    res = runtime_set_server_state(
        db=db,
        cluster=cluster,
        pool=pool,
        server=srv,
        target_state=payload.state,
        target_weight=payload.weight,
        apply_live=payload.apply_live,
    )
    write_audit(
        db,
        current_user.username,
        "server.runtime_control",
        f"{cluster.name}/{pool.name}/{srv.name}",
        f"state={srv.state}, weight={srv.weight}, live={payload.apply_live}",
        "success",
        get_client_ip(request),
    )
    return {
        "server_id": srv.id,
        "state": srv.state,
        "weight": srv.weight,
        "runtime_status": srv.runtime_status,
        **res,
    }


@router.delete("/servers/{server_id}")
def remove_backend_server(
    server_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("pool:member")),
    db: Session = Depends(get_db),
):
    srv = db.get(BackendServer, server_id)
    if not srv:
        raise HTTPException(status_code=404, detail="Backend server not found")
    label = f"{srv.name}({srv.address}:{srv.port})"
    pool = db.get(UpstreamPool, srv.pool_id)
    cluster_id = pool.cluster_id if pool else None
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
    db.delete(srv)
    db.commit()
    cluster = db.get(LBCluster, cluster_id) if cluster_id else None
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"移除后端成员 {label}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "server.delete", f"server:{label}", "", "success", get_client_ip(request))
    return {"message": "Server deleted", "apply_result": apply_result}


@router.get("/listeners")
def list_listeners(
    cluster_id: Optional[int] = Query(default=None),
    current_user: User = Depends(require_permissions("listener:view", "lb:view")),
    db: Session = Depends(get_db),
):
    q = db.query(ListenerRoute)
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
        q = q.filter(ListenerRoute.cluster_id == cluster_id)
    elif allowed_ids is not None:
        if not allowed_ids:
            return []
        q = q.filter(ListenerRoute.cluster_id.in_(allowed_ids))
    return [_serialize_listener(lr) for lr in q.order_by(ListenerRoute.id.asc()).all()]


@router.post("/listeners", status_code=201)
def create_listener(
    payload: ListenerCreate,
    request: Request,
    current_user: User = Depends(require_permissions("listener:write")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, payload.cluster_id)
    cluster = db.get(LBCluster, payload.cluster_id)
    if not cluster:
        raise HTTPException(status_code=404, detail="Cluster not found")
    lr = ListenerRoute(
        cluster_id=payload.cluster_id,
        name=payload.name.strip(),
        protocol=payload.protocol,
        bind_address=payload.bind_address.strip() or "0.0.0.0",
        bind_port=payload.bind_port,
        domains=payload.domains.strip(),
        path_prefix=payload.path_prefix.strip() or "/",
        acl_rules=payload.acl_rules,
        default_pool_id=payload.default_pool_id,
        certificate_id=payload.certificate_id,
        ssl_redirect=payload.ssl_redirect,
        http2_enabled=payload.http2_enabled,
        websocket_enabled=payload.websocket_enabled,
        proxy_protocol=payload.proxy_protocol,
        rate_limit_rps=payload.rate_limit_rps,
        ip_whitelist=payload.ip_whitelist.strip(),
        ip_blacklist=payload.ip_blacklist.strip(),
        custom_directives=payload.custom_directives,
        enabled=payload.enabled,
    )
    db.add(lr)
    db.commit()
    db.refresh(lr)
    apply_result = hot_apply_cluster_config(
        db, cluster, current_user.username, f"创建监听 {lr.name} ({lr.protocol}:{lr.bind_port})"
    )
    write_audit(
        db,
        current_user.username,
        "listener.create",
        f"listener:{lr.name}",
        f"{lr.protocol}:{lr.bind_port}, synced={apply_result.get('applied')}",
        "success" if apply_result.get("status") != "failed" else "failed",
        get_client_ip(request),
    )
    out = _serialize_listener(lr)
    out["apply_result"] = apply_result
    return out


@router.put("/listeners/{listener_id}")
def update_listener(
    listener_id: int,
    payload: ListenerUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("listener:write")),
    db: Session = Depends(get_db),
):
    lr = db.get(ListenerRoute, listener_id)
    if not lr:
        raise HTTPException(status_code=404, detail="Listener not found")
    check_cluster_scope(db, current_user, lr.cluster_id)
    for field in (
        "name",
        "protocol",
        "bind_address",
        "bind_port",
        "domains",
        "path_prefix",
        "acl_rules",
        "ssl_redirect",
        "http2_enabled",
        "websocket_enabled",
        "proxy_protocol",
        "rate_limit_rps",
        "ip_whitelist",
        "ip_blacklist",
        "custom_directives",
        "enabled",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(lr, field, val)
    if "default_pool_id" in payload.model_fields_set:
        lr.default_pool_id = payload.default_pool_id or None
    if "certificate_id" in payload.model_fields_set:
        lr.certificate_id = payload.certificate_id or None
    lr.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(lr)
    cluster = db.get(LBCluster, lr.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"修改监听 {lr.name}")
        if cluster
        else None
    )
    write_audit(
        db,
        current_user.username,
        "listener.update",
        f"listener:{lr.name}",
        f"enabled={lr.enabled}, synced={bool(apply_result and apply_result.get('applied'))}",
        "success" if not apply_result or apply_result.get("status") != "failed" else "failed",
        get_client_ip(request),
    )
    out = _serialize_listener(lr)
    out["apply_result"] = apply_result
    return out


@router.delete("/listeners/{listener_id}")
def delete_listener(
    listener_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("listener:delete")),
    db: Session = Depends(get_db),
):
    lr = db.get(ListenerRoute, listener_id)
    if not lr:
        raise HTTPException(status_code=404, detail="Listener not found")
    check_cluster_scope(db, current_user, lr.cluster_id)
    name = lr.name
    cluster_id = lr.cluster_id
    db.delete(lr)
    db.commit()
    cluster = db.get(LBCluster, cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"删除监听 {name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "listener.delete", f"listener:{name}", "", "success", get_client_ip(request))
    return {"message": "Listener deleted", "apply_result": apply_result}
