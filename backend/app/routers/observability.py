"""Dashboard overview, Prometheus metrics endpoint, Webhook notifications, and audit logs."""

from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import (
    AuditLog,
    BackendServer,
    ConfigSnapshot,
    LBCluster,
    LBNode,
    ListenerRoute,
    NotifyChannel,
    SSLCertificate,
    UpstreamPool,
    User,
)
from app.schemas import NotifyChannelCreate
from app.security import get_client_ip, get_current_user, require_roles
from app.services.audit_service import write_audit
from app.services.crypto_service import crypto_service
from app.services.notify_service import send_webhook_sync
from app.services.telemetry_service import render_prometheus_metrics

router = APIRouter(prefix="/api", tags=["observability"])


def _mask_url(url: str) -> str:
    if len(url) <= 24:
        return "***"
    return f"{url[:18]}...{url[-8:]}"


@router.get("/dashboard/summary")
def get_dashboard_summary(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    total_clusters = db.query(func.count(LBCluster.id)).scalar() or 0
    haproxy_clusters = db.query(func.count(LBCluster.id)).filter(LBCluster.engine == "haproxy").scalar() or 0
    nginx_clusters = db.query(func.count(LBCluster.id)).filter(LBCluster.engine == "nginx").scalar() or 0

    total_nodes = db.query(func.count(LBNode.id)).scalar() or 0
    online_nodes = db.query(func.count(LBNode.id)).filter(LBNode.status == "online").scalar() or 0
    drift_nodes = db.query(func.count(LBNode.id)).filter(LBNode.drift_detected.is_(True)).scalar() or 0
    total_conns = db.query(func.coalesce(func.sum(LBNode.active_conns), 0)).scalar() or 0

    total_pools = db.query(func.count(UpstreamPool.id)).scalar() or 0
    total_servers = db.query(func.count(BackendServer.id)).scalar() or 0
    ready_servers = db.query(func.count(BackendServer.id)).filter(BackendServer.state == "ready").scalar() or 0
    drained_servers = db.query(func.count(BackendServer.id)).filter(BackendServer.state == "drain").scalar() or 0
    maint_servers = db.query(func.count(BackendServer.id)).filter(BackendServer.state == "maint").scalar() or 0
    total_listeners = db.query(func.count(ListenerRoute.id)).scalar() or 0

    now = datetime.now(timezone.utc)
    certs = db.query(SSLCertificate).all()
    expiring_certs = 0
    for c in certs:
        if c.not_after:
            exp = c.not_after if c.not_after.tzinfo else c.not_after.replace(tzinfo=timezone.utc)
            if (exp - now).days <= 30:
                expiring_certs += 1

    recent_snaps = db.query(ConfigSnapshot).order_by(ConfigSnapshot.id.desc()).limit(8).all()
    cluster_names = {c.id: c.name for c in db.query(LBCluster).all()}
    recent_audits = db.query(AuditLog).order_by(AuditLog.id.desc()).limit(8).all()

    return {
        "counts": {
            "total_clusters": total_clusters,
            "haproxy_clusters": haproxy_clusters,
            "nginx_clusters": nginx_clusters,
            "total_nodes": total_nodes,
            "online_nodes": online_nodes,
            "drift_nodes": drift_nodes,
            "total_active_conns": int(total_conns),
            "total_pools": total_pools,
            "total_servers": total_servers,
            "ready_servers": ready_servers,
            "drained_servers": drained_servers,
            "maint_servers": maint_servers,
            "total_listeners": total_listeners,
            "total_certs": len(certs),
            "expiring_certs": expiring_certs,
        },
        "recent_releases": [
            {
                "id": s.id,
                "cluster_id": s.cluster_id,
                "cluster_name": cluster_names.get(s.cluster_id, str(s.cluster_id)),
                "engine": s.engine,
                "version": s.version,
                "status": s.status,
                "triggered_by": s.triggered_by,
                "created_at": s.created_at.isoformat() if s.created_at else None,
            }
            for s in recent_snaps
        ],
        "recent_audits": [
            {
                "id": a.id,
                "username": a.username,
                "action": a.action,
                "resource": a.resource,
                "status": a.status,
                "client_ip": a.client_ip,
                "created_at": a.created_at.isoformat() if a.created_at else None,
            }
            for a in recent_audits
        ],
    }


@router.get("/metrics/prometheus")
def prometheus_metrics(db: Session = Depends(get_db)):
    """Expose Prometheus text metrics for Nightingale / Prometheus scraping."""
    return PlainTextResponse(
        content=render_prometheus_metrics(db),
        media_type="text/plain; version=0.0.4; charset=utf-8",
    )


@router.get("/governance/notifications")
def list_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    items = db.query(NotifyChannel).order_by(NotifyChannel.id.desc()).all()
    return [
        {
            "id": ch.id,
            "name": ch.name,
            "channel_type": ch.channel_type,
            "masked_url": _mask_url(crypto_service.decrypt(ch.webhook_url_enc) or ""),
            "enabled": ch.enabled,
            "on_drift": ch.on_drift,
            "on_failover": ch.on_failover,
            "on_publish_fail": ch.on_publish_fail,
        }
        for ch in items
    ]


@router.post("/governance/notifications", status_code=201)
def create_notification(
    payload: NotifyChannelCreate,
    request: Request,
    current_user: User = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    ch = NotifyChannel(
        name=payload.name.strip(),
        channel_type=payload.channel_type,
        webhook_url_enc=crypto_service.encrypt(payload.webhook_url.strip()) or "",
        enabled=payload.enabled,
        on_drift=payload.on_drift,
        on_failover=payload.on_failover,
        on_publish_fail=payload.on_publish_fail,
    )
    db.add(ch)
    db.commit()
    db.refresh(ch)
    write_audit(db, current_user.username, "notify.create", f"notify:{ch.name}", ch.channel_type, "success", get_client_ip(request))
    return {"id": ch.id, "name": ch.name, "channel_type": ch.channel_type}


@router.post("/governance/notifications/{channel_id}/test")
def test_notification(
    channel_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    ch = db.get(NotifyChannel, channel_id)
    if not ch:
        raise HTTPException(status_code=404, detail="Channel not found")
    url = crypto_service.decrypt(ch.webhook_url_enc)
    if not url:
        raise HTTPException(status_code=400, detail="Invalid webhook URL")
    send_webhook_sync(ch.channel_type, url, "OpenLB Webhook Test", f"Triggered by {current_user.username}")
    write_audit(db, current_user.username, "notify.test", f"notify:{ch.name}", "", "success", get_client_ip(request))
    return {"message": "Dispatched"}


@router.delete("/governance/notifications/{channel_id}")
def delete_notification(
    channel_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    ch = db.get(NotifyChannel, channel_id)
    if not ch:
        raise HTTPException(status_code=404, detail="Channel not found")
    name = ch.name
    db.delete(ch)
    db.commit()
    write_audit(db, current_user.username, "notify.delete", f"notify:{name}", "", "success", get_client_ip(request))
    return {"message": "Deleted"}


@router.get("/audit/logs")
def list_audit_logs(
    username: Optional[str] = Query(default=None),
    action: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    q = db.query(AuditLog)
    if username:
        q = q.filter(AuditLog.username.ilike(f"%{username.strip()}%"))
    if action:
        q = q.filter(AuditLog.action.ilike(f"%{action.strip()}%"))
    if status:
        q = q.filter(AuditLog.status == status.strip())
    total = q.count()
    items = q.order_by(AuditLog.id.desc()).offset(offset).limit(limit).all()
    return {
        "total": total,
        "items": [
            {
                "id": a.id,
                "username": a.username,
                "client_ip": a.client_ip,
                "action": a.action,
                "resource": a.resource,
                "detail": a.detail,
                "status": a.status,
                "created_at": a.created_at.isoformat() if a.created_at else None,
            }
            for a in items
        ],
    }
