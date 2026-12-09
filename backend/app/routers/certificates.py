"""SSL/TLS certificate lifecycle, self-signed generation, and cross-engine PEM distribution routes."""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import LBCluster, ListenerRoute, SSLCertificate, User
from app.schemas import CertSelfSignedRequest, CertUploadRequest
from app.security import get_client_ip, get_current_user, require_roles
from app.services.audit_service import write_audit
from app.services.cert_service import (
    build_engine_cert_files,
    generate_self_signed_cert,
    parse_certificate_pem,
)
from app.services.crypto_service import crypto_service
from app.services.ssh_service import sync_certificate_to_cluster

router = APIRouter(prefix="/api/certificates", tags=["certificates"])


def _serialize_cert(c: SSLCertificate) -> dict:
    days_left = None
    if c.not_after:
        exp = c.not_after if c.not_after.tzinfo else c.not_after.replace(tzinfo=timezone.utc)
        days_left = int((exp - datetime.now(timezone.utc)).total_seconds() // 86400)
    return {
        "id": c.id,
        "name": c.name,
        "domains": c.domains,
        "issuer": c.issuer,
        "not_before": c.not_before.isoformat() if c.not_before else None,
        "not_after": c.not_after.isoformat() if c.not_after else None,
        "days_remaining": days_left,
        "source": c.source,
        "auto_renew": c.auto_renew,
        "created_by": c.created_by,
        "created_at": c.created_at.isoformat() if c.created_at else None,
    }


@router.get("")
def list_certificates(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    certs = db.query(SSLCertificate).order_by(SSLCertificate.id.desc()).all()
    return [_serialize_cert(c) for c in certs]


@router.post("/upload", status_code=201)
def upload_certificate(
    payload: CertUploadRequest,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(SSLCertificate).filter(SSLCertificate.name == name).first():
        raise HTTPException(status_code=409, detail="Certificate name already exists")
    try:
        meta = parse_certificate_pem(payload.cert_pem)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid X.509 PEM certificate: {exc}")

    cert = SSLCertificate(
        name=name,
        domains=meta["domains"],
        issuer=meta["issuer"],
        not_before=meta["not_before"],
        not_after=meta["not_after"],
        cert_pem_enc=crypto_service.encrypt(payload.cert_pem.strip()) or "",
        key_pem_enc=crypto_service.encrypt(payload.key_pem.strip()) or "",
        chain_pem_enc=crypto_service.encrypt(payload.chain_pem.strip()) if payload.chain_pem.strip() else None,
        source="manual",
        auto_renew=payload.auto_renew,
        created_by=current_user.username,
    )
    db.add(cert)
    db.commit()
    db.refresh(cert)
    write_audit(db, current_user.username, "cert.upload", f"cert:{cert.name}", f"domains={cert.domains}", "success", get_client_ip(request))
    return _serialize_cert(cert)


@router.post("/self-signed", status_code=201)
def create_self_signed_certificate(
    payload: CertSelfSignedRequest,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(SSLCertificate).filter(SSLCertificate.name == name).first():
        raise HTTPException(status_code=409, detail="Certificate name already exists")

    cert_pem, key_pem, meta = generate_self_signed_cert(
        payload.common_name, payload.san_domains, payload.valid_days
    )
    cert = SSLCertificate(
        name=name,
        domains=meta["domains"],
        issuer=meta["issuer"],
        not_before=meta["not_before"],
        not_after=meta["not_after"],
        cert_pem_enc=crypto_service.encrypt(cert_pem) or "",
        key_pem_enc=crypto_service.encrypt(key_pem) or "",
        source="self_signed",
        auto_renew=False,
        created_by=current_user.username,
    )
    db.add(cert)
    db.commit()
    db.refresh(cert)
    write_audit(db, current_user.username, "cert.self_signed", f"cert:{cert.name}", f"domains={cert.domains}", "success", get_client_ip(request))
    return _serialize_cert(cert)


@router.get("/{cert_id}/formats")
def inspect_cert_formats(
    cert_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Preview non-secret target file layout for Nginx (split) vs HAProxy (combined PEM)."""
    cert = db.get(SSLCertificate, cert_id)
    if not cert:
        raise HTTPException(status_code=404, detail="Certificate not found")
    cert_pem = crypto_service.decrypt(cert.cert_pem_enc) or ""
    chain_pem = crypto_service.decrypt(cert.chain_pem_enc) or ""
    artifacts = build_engine_cert_files(cert_pem, "-----PRIVATE KEY REDACTED-----", chain_pem)
    return {
        "name": cert.name,
        "nginx_paths": [
            f"/etc/nginx/certs/{cert.name}.fullchain.pem",
            f"/etc/nginx/certs/{cert.name}.privkey.pem",
        ],
        "haproxy_path": f"/etc/haproxy/certs/{cert.name}.pem",
        "nginx_fullchain_preview": artifacts["nginx_fullchain"][:600],
    }


@router.post("/{cert_id}/sync/{cluster_id}")
def sync_cert_to_cluster(
    cert_id: int,
    cluster_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    cert = db.get(SSLCertificate, cert_id)
    cluster = db.get(LBCluster, cluster_id)
    if not cert or not cluster:
        raise HTTPException(status_code=404, detail="Certificate or cluster not found")

    res = sync_certificate_to_cluster(db, cert, cluster)
    write_audit(
        db,
        current_user.username,
        "cert.sync",
        f"cert:{cert.name}->cluster:{cluster.name}",
        f"engine={cluster.engine}, nodes={len(res['results'])}",
        "success",
        get_client_ip(request),
    )
    return res


@router.delete("/{cert_id}")
def delete_certificate(
    cert_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    cert = db.get(SSLCertificate, cert_id)
    if not cert:
        raise HTTPException(status_code=404, detail="Certificate not found")
    db.query(ListenerRoute).filter(ListenerRoute.certificate_id == cert_id).update(
        {ListenerRoute.certificate_id: None}, synchronize_session=False
    )
    name = cert.name
    db.delete(cert)
    db.commit()
    write_audit(db, current_user.username, "cert.delete", f"cert:{name}", "", "success", get_client_ip(request))
    return {"message": "Certificate deleted"}
