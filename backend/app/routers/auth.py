"""Authentication, RBAC user management, and encrypted SSH credential vault routes."""

from datetime import datetime, timezone
from typing import List

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Credential, LBNode, User
from app.schemas import CredentialCreate, CredentialOut, LoginRequest, UserCreate, UserOut, UserUpdate
from app.security import (
    create_access_token,
    get_client_ip,
    get_current_user,
    hash_password,
    require_roles,
    verify_password,
)
from app.services.audit_service import write_audit
from app.services.crypto_service import crypto_service

router = APIRouter(prefix="/api", tags=["auth"])


@router.post("/auth/login")
def login(payload: LoginRequest, request: Request, db: Session = Depends(get_db)):
    user = db.query(User).filter(User.username == payload.username.strip()).first()
    ip = get_client_ip(request)
    if not user or not verify_password(payload.password, user.password_hash):
        write_audit(db, payload.username.strip(), "auth.login", "user", "Invalid credentials", "failed", ip)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid username or password")
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account disabled")

    user.last_login_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(user)
    token = create_access_token(user)
    write_audit(db, user.username, "auth.login", f"user:{user.username}", f"role={user.role}", "success", ip)
    return {"access_token": token, "token_type": "bearer", "user": UserOut.model_validate(user)}


@router.get("/auth/me", response_model=UserOut)
def get_me(current_user: User = Depends(get_current_user)):
    return current_user


@router.get("/auth/users", response_model=List[UserOut])
def list_users(current_user: User = Depends(require_roles("admin")), db: Session = Depends(get_db)):
    return db.query(User).order_by(User.id.asc()).all()


@router.post("/auth/users", response_model=UserOut, status_code=201)
def create_user(
    payload: UserCreate,
    request: Request,
    current_user: User = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    uname = payload.username.strip()
    if db.query(User).filter(User.username == uname).first():
        raise HTTPException(status_code=409, detail="Username already exists")
    u = User(
        username=uname,
        display_name=(payload.display_name or uname).strip(),
        password_hash=hash_password(payload.password),
        role=payload.role,
        is_active=True,
    )
    db.add(u)
    db.commit()
    db.refresh(u)
    write_audit(db, current_user.username, "user.create", f"user:{u.username}", f"role={u.role}", "success", get_client_ip(request))
    return u


@router.put("/auth/users/{user_id}", response_model=UserOut)
def update_user(
    user_id: int,
    payload: UserUpdate,
    request: Request,
    current_user: User = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    u = db.get(User, user_id)
    if not u:
        raise HTTPException(status_code=404, detail="User not found")
    if u.id == current_user.id and (payload.is_active is False or (payload.role and payload.role != "admin")):
        raise HTTPException(status_code=400, detail="Cannot disable or demote your own admin account")
    if payload.display_name is not None:
        u.display_name = payload.display_name.strip() or u.username
    if payload.role is not None:
        u.role = payload.role
    if payload.is_active is not None:
        u.is_active = payload.is_active
    if payload.password:
        u.password_hash = hash_password(payload.password)
    db.commit()
    db.refresh(u)
    write_audit(db, current_user.username, "user.update", f"user:{u.username}", f"active={u.is_active},role={u.role}", "success", get_client_ip(request))
    return u


@router.get("/credentials", response_model=List[CredentialOut])
def list_credentials(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    items = db.query(Credential).order_by(Credential.id.desc()).all()
    return [
        CredentialOut(
            id=c.id,
            name=c.name,
            cred_type=c.cred_type,
            username=c.username,
            has_secret=bool(c.secret_enc),
            description=c.description,
            created_by=c.created_by,
            created_at=c.created_at,
        )
        for c in items
    ]


@router.post("/credentials", response_model=CredentialOut, status_code=201)
def create_credential(
    payload: CredentialCreate,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(Credential).filter(Credential.name == name).first():
        raise HTTPException(status_code=409, detail="Credential name already exists")
    c = Credential(
        name=name,
        cred_type=payload.cred_type,
        username=payload.username.strip() or "root",
        secret_enc=crypto_service.encrypt(payload.secret),
        passphrase_enc=crypto_service.encrypt(payload.passphrase) if payload.passphrase else None,
        description=payload.description.strip(),
        created_by=current_user.username,
    )
    db.add(c)
    db.commit()
    db.refresh(c)
    write_audit(db, current_user.username, "credential.create", f"cred:{c.name}", f"type={c.cred_type}", "success", get_client_ip(request))
    return CredentialOut(
        id=c.id,
        name=c.name,
        cred_type=c.cred_type,
        username=c.username,
        has_secret=bool(c.secret_enc),
        description=c.description,
        created_by=c.created_by,
        created_at=c.created_at,
    )


@router.delete("/credentials/{cred_id}")
def delete_credential(
    cred_id: int,
    request: Request,
    current_user: User = Depends(require_roles("admin", "operator")),
    db: Session = Depends(get_db),
):
    c = db.get(Credential, cred_id)
    if not c:
        raise HTTPException(status_code=404, detail="Credential not found")
    db.query(LBNode).filter(LBNode.credential_id == cred_id).update({LBNode.credential_id: None}, synchronize_session=False)
    name = c.name
    db.delete(c)
    db.commit()
    write_audit(db, current_user.username, "credential.delete", f"cred:{name}", "", "success", get_client_ip(request))
    return {"message": "Credential deleted"}
