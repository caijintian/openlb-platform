"""Operational and security audit trail writer."""

from sqlalchemy.orm import Session

from ..models import AuditLog


def write_audit(
    db: Session,
    username: str,
    action: str,
    resource: str = "",
    detail: str = "",
    status: str = "success",
    client_ip: str = "",
) -> None:
    entry = AuditLog(
        username=username,
        client_ip=client_ip,
        action=action,
        resource=resource[:255],
        detail=detail[:4000],
        status=status,
    )
    db.add(entry)
    db.commit()
