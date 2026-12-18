"""Change Center routes: dual-engine config render, Side-by-Side Diff, atomic canary publish, and snapshot rollback."""

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import ConfigSnapshot, LBCluster, User
from app.schemas import PublishClusterRequest
from app.security import check_cluster_scope, get_client_ip, require_permissions
from app.services.audit_service import write_audit
from app.services.crypto_service import crypto_service
from app.services.renderer_service import (
    build_unified_diff,
    render_haproxy_config,
    render_keepalived_config,
    render_nginx_configs,
)
from app.services.ssh_service import publish_cluster_transaction

router = APIRouter(prefix="/api/releases", tags=["releases"])


@router.get("/{cluster_id}/preview")
def preview_cluster_config(
    cluster_id: int,
    current_user: User = Depends(require_permissions("lb:view")),
    db: Session = Depends(get_db),
):
    """Render live HAProxy or Nginx configs + Keepalived templates and diff against last snapshot."""
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")

    last_snap = (
        db.query(ConfigSnapshot)
        .filter(ConfigSnapshot.cluster_id == cl.id)
        .order_by(ConfigSnapshot.version.desc())
        .first()
    )
    prev_cfg = last_snap.rendered_config if last_snap else ""

    if cl.engine == "haproxy":
        rendered_main = render_haproxy_config(db, cl)
        rendered_upstreams = ""
    else:
        rendered_main, rendered_upstreams = render_nginx_configs(db, cl)

    vrrp_pass = crypto_service.decrypt(cl.vrrp_auth_pass_enc) or "openlb88"
    diff_txt = build_unified_diff(prev_cfg, rendered_main, label=f"{cl.name}.{cl.engine}")
    return {
        "cluster_id": cl.id,
        "cluster_name": cl.name,
        "engine": cl.engine,
        "current_version": cl.config_version,
        "rendered_config": rendered_main,
        "rendered_upstreams": rendered_upstreams,
        "keepalived_master": render_keepalived_config(cl, "master", 110, vrrp_pass) if cl.keepalived_enabled else "",
        "keepalived_backup": render_keepalived_config(cl, "backup", 90, vrrp_pass) if cl.keepalived_enabled else "",
        "diff": diff_txt,
        "has_changes": bool(diff_txt.strip()),
    }


@router.post("/{cluster_id}/publish")
def publish_cluster(
    cluster_id: int,
    payload: PublishClusterRequest,
    request: Request,
    current_user: User = Depends(require_permissions("lb:create")),
    db: Session = Depends(get_db),
):
    """Execute 4-stage atomic publish (Backup-first Canary -> Syntax check -> Reload -> Auto-rollback)."""
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    if not cl:
        raise HTTPException(status_code=404, detail="Cluster not found")

    snap = publish_cluster_transaction(
        db=db,
        cluster=cl,
        triggered_by=current_user.username,
        canary_backup_first=payload.canary_backup_first,
        dry_run=payload.dry_run,
        override_config=payload.override_config,
        sync_keepalived=payload.sync_keepalived,
        comment=payload.comment,
    )
    write_audit(
        db,
        current_user.username,
        "release.publish",
        f"cluster:{cl.name}:v{snap.version}",
        f"status={snap.status}, dry_run={payload.dry_run}, canary={payload.canary_backup_first}",
        "success" if snap.status in ("published", "staged") else "failed",
        get_client_ip(request),
    )
    return {
        "id": snap.id,
        "version": snap.version,
        "status": snap.status,
        "diff_summary": snap.diff_summary,
        "publish_log": snap.publish_log,
        "created_at": snap.created_at.isoformat() if snap.created_at else None,
    }


@router.get("/{cluster_id}/snapshots")
def list_snapshots(
    cluster_id: int,
    current_user: User = Depends(require_permissions("lb:view")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, cluster_id)
    snaps = (
        db.query(ConfigSnapshot)
        .filter(ConfigSnapshot.cluster_id == cluster_id)
        .order_by(ConfigSnapshot.id.desc())
        .limit(50)
        .all()
    )
    return [
        {
            "id": s.id,
            "cluster_id": s.cluster_id,
            "version": s.version,
            "engine": s.engine,
            "status": s.status,
            "canary_mode": s.canary_mode,
            "diff_summary": s.diff_summary,
            "publish_log": s.publish_log,
            "rendered_config": s.rendered_config,
            "triggered_by": s.triggered_by,
            "created_at": s.created_at.isoformat() if s.created_at else None,
        }
        for s in snaps
    ]


@router.post("/{cluster_id}/rollback/{snapshot_id}")
def rollback_to_snapshot(
    cluster_id: int,
    snapshot_id: int,
    request: Request,
    dry_run: bool = False,
    current_user: User = Depends(require_permissions("lb:create")),
    db: Session = Depends(get_db),
):
    """Roll back a cluster to any historical configuration snapshot via atomic publish pipeline."""
    check_cluster_scope(db, current_user, cluster_id)
    cl = db.get(LBCluster, cluster_id)
    target = db.get(ConfigSnapshot, snapshot_id)
    if not cl or not target or target.cluster_id != cl.id:
        raise HTTPException(status_code=404, detail="Snapshot not found for this cluster")

    snap = publish_cluster_transaction(
        db=db,
        cluster=cl,
        triggered_by=current_user.username,
        canary_backup_first=True,
        dry_run=dry_run,
        override_config=target.rendered_config,
        comment=f"Rollback to snapshot v{target.version} (id={target.id})",
    )
    if snap.status == "published":
        snap.status = "rolled_back"
        db.commit()
    write_audit(
        db,
        current_user.username,
        "release.rollback",
        f"cluster:{cl.name}:from_v{target.version}_to_v{snap.version}",
        f"status={snap.status}",
        "success" if snap.status != "failed" else "failed",
        get_client_ip(request),
    )
    return {
        "id": snap.id,
        "version": snap.version,
        "status": snap.status,
        "publish_log": snap.publish_log,
    }
