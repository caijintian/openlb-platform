"""Authentication, granular RBAC roles & user scope management, and encrypted SSH credential vault routes."""

from datetime import datetime, timezone
import json
import re
from typing import List
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Credential, LBNode, Role, User
from app.schemas import (
    CredentialCreate,
    CredentialOut,
    LoginRequest,
    RoleCreate,
    RoleUpdate,
    UserCreate,
    UserUpdate,
)
from app.security import (
    ALL_PERMISSION_CODES,
    ALL_PERMISSION_SET,
    PERMISSION_CATALOG,
    create_access_token,
    get_client_ip,
    get_current_user,
    hash_password,
    normalize_role_code,
    parse_json_list,
    require_permissions,
    serialize_user_with_rbac,
    verify_password,
)
from app.services.audit_service import write_audit
from app.services.crypto_service import crypto_service

router = APIRouter(prefix="/api", tags=["auth"])


def _serialize_role(db: Session, r: Role) -> dict:
    perms = (
        list(ALL_PERMISSION_CODES)
        if r.code == "super_admin"
        else [p for p in parse_json_list(r.permissions_json) if p in ALL_PERMISSION_SET]
    )
    user_count = db.query(User).filter(User.role == r.code).count()
    return {
        "id": r.id,
        "code": r.code,
        "name": r.name,
        "description": r.description,
        "is_builtin": bool(r.is_builtin),
        "permissions": perms,
        "user_count": user_count,
        "created_at": r.created_at.isoformat() if r.created_at else None,
    }


def _count_active_super_admins(db: Session, exclude_user_id: int = -1) -> int:
    rows = db.query(User).filter(User.is_active.is_(True), User.id != exclude_user_id).all()
    return sum(1 for u in rows if normalize_role_code(u.role) == "super_admin")


@router.post("/auth/login")
def login(payload: LoginRequest, request: Request, db: Session = Depends(get_db)):
    user = db.query(User).filter(User.username == payload.username.strip()).first()
    ip = get_client_ip(request)
    if not user or not verify_password(payload.password, user.password_hash):
        write_audit(db, payload.username.strip(), "auth.login", "user", "Invalid credentials", "failed", ip)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="用户名或密码错误")
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="账号已禁用")

    user.last_login_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(user)
    token = create_access_token(user)
    user_data = serialize_user_with_rbac(db, user)
    write_audit(db, user.username, "auth.login", f"user:{user.username}", f"role={user_data['role']}", "success", ip)
    return {"access_token": token, "token_type": "bearer", "user": user_data}


@router.get("/auth/me")
def get_me(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return serialize_user_with_rbac(db, current_user)


@router.get("/auth/permissions")
def list_permissions(current_user: User = Depends(get_current_user)):
    return PERMISSION_CATALOG


@router.get("/auth/roles")
def list_roles(
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    roles = db.query(Role).order_by(Role.is_builtin.desc(), Role.id.asc()).all()
    return [_serialize_role(db, r) for r in roles]


@router.post("/auth/roles", status_code=201)
def create_role(
    payload: RoleCreate,
    request: Request,
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(Role).filter(Role.name == name).first():
        raise HTTPException(status_code=409, detail="角色名称已存在")

    raw_code = re.sub(r"[^a-zA-Z0-9_-]", "", (payload.code or "").strip().lower())
    code = raw_code or f"custom_{uuid.uuid4().hex[:8]}"
    if db.query(Role).filter(Role.code == code).first():
        raise HTTPException(status_code=409, detail="角色编码已存在")

    valid_perms = [p for p in payload.permissions if p in ALL_PERMISSION_SET]
    role = Role(
        code=code,
        name=name,
        description=payload.description.strip(),
        is_builtin=False,
        permissions_json=json.dumps(valid_perms, ensure_ascii=False),
    )
    db.add(role)
    db.commit()
    db.refresh(role)
    write_audit(
        db,
        current_user.username,
        "role.create",
        f"role:{role.name}",
        f"code={role.code}, perms={len(valid_perms)}",
        "success",
        get_client_ip(request),
    )
    return _serialize_role(db, role)


@router.put("/auth/roles/{role_id}")
def update_role(
    role_id: int,
    payload: RoleUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    role = db.get(Role, role_id)
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")
    if role.code == "super_admin" and payload.permissions is not None:
        if set(payload.permissions) != ALL_PERMISSION_SET:
            raise HTTPException(status_code=400, detail="超级管理员角色固定拥有全部权限，不可裁剪")

    if payload.name is not None:
        new_name = payload.name.strip()
        if new_name and new_name != role.name:
            if db.query(Role).filter(Role.name == new_name, Role.id != role.id).first():
                raise HTTPException(status_code=409, detail="角色名称已存在")
            role.name = new_name
    if payload.description is not None:
        role.description = payload.description.strip()
    if payload.permissions is not None and role.code != "super_admin":
        valid_perms = [p for p in payload.permissions if p in ALL_PERMISSION_SET]
        role.permissions_json = json.dumps(valid_perms, ensure_ascii=False)

    db.commit()
    db.refresh(role)
    write_audit(
        db,
        current_user.username,
        "role.update",
        f"role:{role.name}",
        f"code={role.code}",
        "success",
        get_client_ip(request),
    )
    return _serialize_role(db, role)


@router.delete("/auth/roles/{role_id}")
def delete_role(
    role_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    role = db.get(Role, role_id)
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")
    if role.is_builtin:
        raise HTTPException(status_code=400, detail="系统内置角色不可删除")
    bound_users = db.query(User).filter(User.role == role.code).count()
    if bound_users > 0:
        raise HTTPException(status_code=400, detail=f"仍有 {bound_users} 个账号绑定此角色，请先调整账号角色后再删除")
    name = role.name
    code = role.code
    db.delete(role)
    db.commit()
    write_audit(db, current_user.username, "role.delete", f"role:{name}", f"code={code}", "success", get_client_ip(request))
    return {"message": "角色已删除"}


@router.get("/auth/users")
def list_users(
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    users = db.query(User).order_by(User.id.asc()).all()
    return [serialize_user_with_rbac(db, u) for u in users]


@router.post("/auth/users", status_code=201)
def create_user(
    payload: UserCreate,
    request: Request,
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    uname = payload.username.strip()
    if db.query(User).filter(User.username == uname).first():
        raise HTTPException(status_code=409, detail="登录账号已存在")

    role_code = normalize_role_code(payload.role)
    if not db.query(Role).filter(Role.code == role_code).first():
        raise HTTPException(status_code=400, detail="所选角色不存在")

    scope_type = "all" if role_code == "super_admin" else (payload.scope_type or "all")
    scope_values = [] if scope_type == "all" else [str(v).strip() for v in payload.scope_values if str(v).strip()]

    u = User(
        username=uname,
        display_name=(payload.display_name or uname).strip(),
        password_hash=hash_password(payload.password),
        role=role_code,
        scope_type=scope_type,
        scope_values_json=json.dumps(scope_values, ensure_ascii=False),
        is_active=True,
    )
    db.add(u)
    db.commit()
    db.refresh(u)
    write_audit(db, current_user.username, "user.create", f"user:{u.username}", f"role={u.role}", "success", get_client_ip(request))
    return serialize_user_with_rbac(db, u)


@router.put("/auth/users/{user_id}")
def update_user(
    user_id: int,
    payload: UserUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    u = db.get(User, user_id)
    if not u:
        raise HTTPException(status_code=404, detail="账号不存在")

    next_role = normalize_role_code(payload.role) if payload.role is not None else normalize_role_code(u.role)
    if payload.role is not None and not db.query(Role).filter(Role.code == next_role).first():
        raise HTTPException(status_code=400, detail="所选角色不存在")

    next_active = payload.is_active if payload.is_active is not None else u.is_active
    if u.id == current_user.id and (not next_active or next_role != "super_admin"):
        raise HTTPException(status_code=400, detail="不能禁用或降级当前登录的超级管理员账号")
    if normalize_role_code(u.role) == "super_admin" and (not next_active or next_role != "super_admin"):
        if _count_active_super_admins(db, exclude_user_id=u.id) == 0:
            raise HTTPException(status_code=400, detail="系统至少需要保留一个启用的超级管理员账号")

    if payload.display_name is not None:
        u.display_name = payload.display_name.strip() or u.username
    if payload.role is not None:
        u.role = next_role
    if next_role == "super_admin":
        u.scope_type = "all"
        u.scope_values_json = "[]"
    else:
        if payload.scope_type is not None:
            u.scope_type = payload.scope_type
            if payload.scope_type == "all":
                u.scope_values_json = "[]"
        if payload.scope_values is not None and u.scope_type != "all":
            clean_vals = [str(v).strip() for v in payload.scope_values if str(v).strip()]
            u.scope_values_json = json.dumps(clean_vals, ensure_ascii=False)
    if payload.is_active is not None:
        u.is_active = payload.is_active
    if payload.password:
        u.password_hash = hash_password(payload.password)

    db.commit()
    db.refresh(u)
    write_audit(
        db,
        current_user.username,
        "user.update",
        f"user:{u.username}",
        f"active={u.is_active},role={u.role}",
        "success",
        get_client_ip(request),
    )
    return serialize_user_with_rbac(db, u)


@router.delete("/auth/users/{user_id}")
def delete_user(
    user_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("iam:manage")),
    db: Session = Depends(get_db),
):
    u = db.get(User, user_id)
    if not u:
        raise HTTPException(status_code=404, detail="账号不存在")
    if u.id == current_user.id:
        raise HTTPException(status_code=400, detail="不能删除当前登录账号")
    if normalize_role_code(u.role) == "super_admin" and _count_active_super_admins(db, exclude_user_id=u.id) == 0:
        raise HTTPException(status_code=400, detail="系统至少需要保留一个超级管理员账号")
    uname = u.username
    db.delete(u)
    db.commit()
    write_audit(db, current_user.username, "user.delete", f"user:{uname}", "", "success", get_client_ip(request))
    return {"message": "账号已删除"}


@router.get("/credentials", response_model=List[CredentialOut])
def list_credentials(
    current_user: User = Depends(require_permissions("cred:manage", "node:manage")),
    db: Session = Depends(get_db),
):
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
    current_user: User = Depends(require_permissions("cred:manage")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(Credential).filter(Credential.name == name).first():
        raise HTTPException(status_code=409, detail="凭据名称已存在")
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
    current_user: User = Depends(require_permissions("cred:manage")),
    db: Session = Depends(get_db),
):
    c = db.get(Credential, cred_id)
    if not c:
        raise HTTPException(status_code=404, detail="凭据不存在")
    db.query(LBNode).filter(LBNode.credential_id == cred_id).update({LBNode.credential_id: None}, synchronize_session=False)
    name = c.name
    db.delete(c)
    db.commit()
    write_audit(db, current_user.username, "credential.delete", f"cred:{name}", "", "success", get_client_ip(request))
    return {"message": "凭据已删除"}
