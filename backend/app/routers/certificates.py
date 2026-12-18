"""SSL/TLS certificate lifecycle, file attachment upload, one-click issuance, and cross-engine PEM distribution."""

from datetime import datetime, timezone
from pathlib import Path
import re
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import PlainTextResponse
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import LBCluster, ListenerRoute, SSLCertificate, User
from app.schemas import CertQuickIssueRequest, CertSelfSignedRequest, CertUploadRequest
from app.security import check_cluster_scope, get_client_ip, require_permissions
from app.services.audit_service import write_audit
from app.services.cert_service import (
    build_engine_cert_files,
    generate_self_signed_cert,
    parse_certificate_pem,
    split_combined_pem,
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


def _make_unique_cert_name(db: Session, base_name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]", "-", (base_name or "").strip().lstrip("*."))
    cleaned = cleaned.strip("-.") or "ssl-cert"
    candidate = cleaned[:110]
    idx = 2
    while db.query(SSLCertificate).filter(SSLCertificate.name == candidate).first():
        candidate = f"{cleaned[:100]}-{idx}"
        idx += 1
    return candidate


@router.get("")
def list_certificates(
    current_user: User = Depends(require_permissions("cert:view", "cert:manage", "listener:write")),
    db: Session = Depends(get_db),
):
    certs = db.query(SSLCertificate).order_by(SSLCertificate.id.desc()).all()
    return [_serialize_cert(c) for c in certs]


@router.post("/upload", status_code=201)
def upload_certificate(
    payload: CertUploadRequest,
    request: Request,
    current_user: User = Depends(require_permissions("cert:manage")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(SSLCertificate).filter(SSLCertificate.name == name).first():
        raise HTTPException(status_code=409, detail="证书名称已存在")
    try:
        meta = parse_certificate_pem(payload.cert_pem)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"无效的 X.509 PEM 证书内容: {exc}")

    cert = SSLCertificate(
        name=name,
        domains=meta["domains"],
        issuer=meta["issuer"],
        not_before=meta["not_before"],
        not_after=meta["not_after"],
        cert_pem_enc=crypto_service.encrypt(payload.cert_pem.strip()) or "",
        key_pem_enc=crypto_service.encrypt(payload.key_pem.strip()) or "",
        chain_pem_enc=crypto_service.encrypt(payload.chain_pem.strip()) if payload.chain_pem.strip() else None,
        source="upload",
        auto_renew=payload.auto_renew,
        created_by=current_user.username,
    )
    db.add(cert)
    db.commit()
    db.refresh(cert)
    write_audit(db, current_user.username, "cert.upload", f"cert:{cert.name}", f"domains={cert.domains}", "success", get_client_ip(request))
    return _serialize_cert(cert)


@router.post("/upload-file", status_code=201)
async def upload_certificate_files(
    request: Request,
    cert_file: UploadFile = File(...),
    key_file: Optional[UploadFile] = File(default=None),
    chain_file: Optional[UploadFile] = File(default=None),
    name: str = Form(default=""),
    auto_renew: bool = Form(default=False),
    current_user: User = Depends(require_permissions("cert:manage")),
    db: Session = Depends(get_db),
):
    """Upload SSL certificate (.crt/.pem/.cer) and private key (.key/.pem) directly as file attachments."""
    raw_cert_bytes = await cert_file.read()
    raw_cert_text = raw_cert_bytes.decode("utf-8", errors="replace").strip()
    leaf_pem, embedded_chain, embedded_key = split_combined_pem(raw_cert_text)
    cert_pem = leaf_pem or raw_cert_text

    key_pem = ""
    if key_file is not None:
        key_bytes = await key_file.read()
        key_pem = key_bytes.decode("utf-8", errors="replace").strip()
    elif embedded_key:
        key_pem = embedded_key

    if not key_pem or "PRIVATE KEY" not in key_pem:
        raise HTTPException(status_code=400, detail="请上传有效的私钥文件 (.key / .pem)，或上传合并了私钥的 PEM 文件")

    chain_pem = embedded_chain
    if chain_file is not None:
        ch_bytes = await chain_file.read()
        ch_txt = ch_bytes.decode("utf-8", errors="replace").strip()
        if ch_txt:
            chain_pem = (chain_pem + "\n" + ch_txt).strip() if chain_pem else ch_txt

    try:
        meta = parse_certificate_pem(cert_pem)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"证书文件解析失败，请确认是 PEM/CRT 文本格式证书: {exc}")

    if name.strip():
        final_name = name.strip()
        if db.query(SSLCertificate).filter(SSLCertificate.name == final_name).first():
            raise HTTPException(status_code=409, detail="证书名称已存在")
    else:
        stem = Path(cert_file.filename or "").stem
        base = meta.get("primary_domain") or stem or "uploaded-cert"
        final_name = _make_unique_cert_name(db, base)

    cert = SSLCertificate(
        name=final_name,
        domains=meta["domains"],
        issuer=meta["issuer"],
        not_before=meta["not_before"],
        not_after=meta["not_after"],
        cert_pem_enc=crypto_service.encrypt(cert_pem) or "",
        key_pem_enc=crypto_service.encrypt(key_pem) or "",
        chain_pem_enc=crypto_service.encrypt(chain_pem) if chain_pem else None,
        source="upload",
        auto_renew=auto_renew,
        created_by=current_user.username,
    )
    db.add(cert)
    db.commit()
    db.refresh(cert)
    write_audit(
        db,
        current_user.username,
        "cert.upload_file",
        f"cert:{cert.name}",
        f"file={cert_file.filename},domains={cert.domains}",
        "success",
        get_client_ip(request),
    )
    return _serialize_cert(cert)


@router.post("/quick-issue", status_code=201)
def quick_issue_certificate(
    payload: CertQuickIssueRequest,
    request: Request,
    current_user: User = Depends(require_permissions("cert:manage")),
    db: Session = Depends(get_db),
):
    """One-click SSL certificate issuance: auto-derives SANs/VIP/domains from instance or single input and optionally syncs."""
    if payload.cluster_id:
        check_cluster_scope(db, current_user, payload.cluster_id)
    cluster = db.get(LBCluster, payload.cluster_id) if payload.cluster_id else None
    extra_sans: List[str] = []

    if payload.san_domains.strip():
        extra_sans.extend(
            x.strip() for x in re.split(r"[,;\s]+", payload.san_domains) if x.strip()
        )

    if cluster:
        if cluster.vip_address and cluster.vip_address not in extra_sans:
            extra_sans.append(cluster.vip_address)
        for nd in cluster.nodes:
            if nd.address and nd.address not in extra_sans:
                extra_sans.append(nd.address)
        for lr in cluster.listeners:
            for d in re.split(r"[,;\s]+", lr.domains or ""):
                if d.strip() and d.strip() not in ("_", "*") and d.strip() not in extra_sans:
                    extra_sans.append(d.strip())

    cn = payload.domain_or_ip.strip()
    if not cn:
        if cluster and cluster.vip_address:
            cn = cluster.vip_address
        elif extra_sans:
            cn = extra_sans[0]
        elif cluster:
            cn = f"{cluster.name}.internal"
        else:
            cn = "openlb.internal"

    cert_pem, key_pem, meta = generate_self_signed_cert(
        common_name=cn,
        san_domains=",".join(extra_sans),
        valid_days=payload.valid_days or 3650,
        include_wildcard=True,
    )

    if payload.name.strip():
        final_name = payload.name.strip()
        if db.query(SSLCertificate).filter(SSLCertificate.name == final_name).first():
            raise HTTPException(status_code=409, detail="证书名称已存在")
    else:
        prefix = f"{cluster.name}-{cn}" if cluster else f"cert-{cn}"
        final_name = _make_unique_cert_name(db, prefix)

    cert = SSLCertificate(
        name=final_name,
        domains=meta["domains"],
        issuer=meta["issuer"],
        not_before=meta["not_before"],
        not_after=meta["not_after"],
        cert_pem_enc=crypto_service.encrypt(cert_pem) or "",
        key_pem_enc=crypto_service.encrypt(key_pem) or "",
        source="quick_issued",
        auto_renew=False,
        created_by=current_user.username,
    )
    db.add(cert)
    db.commit()
    db.refresh(cert)

    sync_result = None
    if payload.auto_sync and cluster and cluster.nodes:
        sync_result = sync_certificate_to_cluster(db, cert, cluster)

    write_audit(
        db,
        current_user.username,
        "cert.quick_issue",
        f"cert:{cert.name}",
        f"domains={cert.domains},synced={bool(sync_result)}",
        "success",
        get_client_ip(request),
    )
    out = _serialize_cert(cert)
    if sync_result is not None:
        out["sync_result"] = sync_result
    return out


@router.post("/self-signed", status_code=201)
def create_self_signed_certificate(
    payload: CertSelfSignedRequest,
    request: Request,
    current_user: User = Depends(require_permissions("cert:manage")),
    db: Session = Depends(get_db),
):
    final_name = payload.name.strip() if payload.name.strip() else _make_unique_cert_name(db, payload.common_name)
    if db.query(SSLCertificate).filter(SSLCertificate.name == final_name).first():
        raise HTTPException(status_code=409, detail="证书名称已存在")

    cert_pem, key_pem, meta = generate_self_signed_cert(
        payload.common_name, payload.san_domains, payload.valid_days
    )
    cert = SSLCertificate(
        name=final_name,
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


@router.get("/{cert_id}/download")
def download_certificate_artifact(
    cert_id: int,
    kind: str = Query(default="combined", pattern="^(combined|crt|key)$"),
    current_user: User = Depends(require_permissions("cert:manage")),
    db: Session = Depends(get_db),
):
    """Download combined PEM (HAProxy), fullchain CRT (Nginx), or private KEY."""
    cert = db.get(SSLCertificate, cert_id)
    if not cert:
        raise HTTPException(status_code=404, detail="Certificate not found")
    cert_pem = crypto_service.decrypt(cert.cert_pem_enc) or ""
    key_pem = crypto_service.decrypt(cert.key_pem_enc) or ""
    chain_pem = crypto_service.decrypt(cert.chain_pem_enc) or ""
    files = build_engine_cert_files(cert_pem, key_pem, chain_pem)

    if kind == "crt":
        body = files["nginx_fullchain"]
        ext = "crt"
    elif kind == "key":
        body = files["nginx_privkey"]
        ext = "key"
    else:
        body = files["haproxy_combined"]
        ext = "pem"

    filename = f"{cert.name}.{ext}"
    return PlainTextResponse(
        content=body,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/{cert_id}/formats")
def inspect_cert_formats(
    cert_id: int,
    current_user: User = Depends(require_permissions("cert:view", "cert:manage")),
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
    current_user: User = Depends(require_permissions("cert:manage")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, cluster_id)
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
    current_user: User = Depends(require_permissions("cert:manage")),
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
