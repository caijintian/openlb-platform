"""Password hashing, JWT session handling, granular 18-permission RBAC, and instance scope guards."""

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from typing import Callable, Dict, List, Optional, Set

from fastapi import Depends, HTTPException, Query, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import jwt
from sqlalchemy.orm import Session

from .config import settings
from .database import get_db
from .models import LBCluster, Role, User

bearer_scheme = HTTPBearer(auto_error=False)

PERMISSION_CATALOG: List[Dict] = [
    {
        "group": "流量与监控",
        "items": [
            {"code": "monitor:view", "label": "查看端口流量带宽与链路拓扑"},
        ],
    },
    {
        "group": "实例与计算节点",
        "items": [
            {"code": "lb:view", "label": "查看负载均衡实例列表与详情"},
            {"code": "lb:create", "label": "新建与修改负载均衡实例属性"},
            {"code": "lb:delete", "label": "删除负载均衡实例"},
            {"code": "node:manage", "label": "接入、移除计算节点与触发巡检"},
        ],
    },
    {
        "group": "监听与转发规则",
        "items": [
            {"code": "listener:view", "label": "查看监听端口与转发规则"},
            {"code": "listener:write", "label": "新建、修改、启停监听规则"},
            {"code": "listener:delete", "label": "删除监听规则"},
        ],
    },
    {
        "group": "后端服务器组与流量调度",
        "items": [
            {"code": "pool:view", "label": "查看后端服务器组与成员健康状态"},
            {"code": "pool:traffic", "label": "实时流量调度（上线 / 平滑排空 / 摘流 / 调整权重）"},
            {"code": "pool:member", "label": "添加与移除后端业务服务器"},
            {"code": "pool:manage", "label": "新建、修改健康检查策略与删除服务器组"},
        ],
    },
    {
        "group": "SSL 证书与主机凭据",
        "items": [
            {"code": "cert:view", "label": "查看 SSL 证书与到期时间"},
            {"code": "cert:manage", "label": "签发、上传、下载、分发与删除 SSL 证书"},
            {"code": "cred:manage", "label": "管理主机 SSH 登录凭据库"},
        ],
    },
    {
        "group": "系统治理与权限分配",
        "items": [
            {"code": "audit:view", "label": "查阅全量中文操作审计日志"},
            {"code": "notify:manage", "label": "配置告警 Webhook 通知渠道"},
            {"code": "iam:manage", "label": "管理平台账号、角色矩阵与实例范围授权"},
        ],
    },
]

ALL_PERMISSION_CODES: List[str] = [
    item["code"] for group in PERMISSION_CATALOG for item in group["items"]
]
ALL_PERMISSION_SET: Set[str] = set(ALL_PERMISSION_CODES)

LEGACY_ROLE_ALIASES: Dict[str, str] = {
    "admin": "super_admin",
    "operator": "sre_ops",
    "viewer": "auditor",
}

BUILTIN_ROLES: List[Dict] = [
    {
        "code": "super_admin",
        "name": "超级管理员",
        "description": "拥有平台全部功能模块的读写权限及账号角色分配权限",
        "permissions": ALL_PERMISSION_CODES,
    },
    {
        "code": "net_admin",
        "name": "网络基础设施管理员",
        "description": "负责实例、计算节点、SSH 凭据、监听与后端组全生命周期管理（不含账号权限分配）",
        "permissions": [p for p in ALL_PERMISSION_CODES if p != "iam:manage"],
    },
    {
        "code": "sre_ops",
        "name": "应用运维工程师",
        "description": "负责业务监听配置、后端扩缩容、流量摘流与 SSL 证书管理（无权删除实例或触碰主机 SSH 凭据）",
        "permissions": [
            "monitor:view",
            "lb:view",
            "listener:view",
            "listener:write",
            "listener:delete",
            "pool:view",
            "pool:traffic",
            "pool:member",
            "pool:manage",
            "cert:view",
            "cert:manage",
            "audit:view",
        ],
    },
    {
        "code": "traffic_duty",
        "name": "发布值班员（流量调度）",
        "description": "发版窗口专用最小权限：仅允许对授权实例执行后端节点上线、平滑排空、摘流与权重调整",
        "permissions": [
            "monitor:view",
            "lb:view",
            "listener:view",
            "pool:view",
            "pool:traffic",
        ],
    },
    {
        "code": "cert_sec",
        "name": "安全与证书管理员",
        "description": "专职管理 SSL 证书签发、上传、节点分发与操作审计日志核查",
        "permissions": [
            "monitor:view",
            "lb:view",
            "listener:view",
            "cert:view",
            "cert:manage",
            "audit:view",
        ],
    },
    {
        "code": "auditor",
        "name": "只读审计员",
        "description": "只读查阅流量监控、实例拓扑与操作审计记录，无任何变更权限",
        "permissions": [
            "monitor:view",
            "lb:view",
            "listener:view",
            "pool:view",
            "cert:view",
            "audit:view",
        ],
    },
]

_BUILTIN_MAP: Dict[str, Dict] = {r["code"]: r for r in BUILTIN_ROLES}


def normalize_role_code(code: str) -> str:
    c = (code or "").strip()
    return LEGACY_ROLE_ALIASES.get(c, c or "auditor")


def parse_json_list(raw: Optional[str]) -> List:
    if not raw:
        return []
    try:
        val = json.loads(raw)
        return val if isinstance(val, list) else []
    except Exception:
        return []


def resolve_role_info(db: Session, role_code: str) -> Dict:
    norm = normalize_role_code(role_code)
    role_obj = db.query(Role).filter(Role.code == norm).first()
    if role_obj:
        perms = (
            ALL_PERMISSION_CODES
            if role_obj.code == "super_admin"
            else [p for p in parse_json_list(role_obj.permissions_json) if p in ALL_PERMISSION_SET]
        )
        return {
            "code": role_obj.code,
            "name": role_obj.name,
            "permissions": perms,
        }
    preset = _BUILTIN_MAP.get(norm)
    if preset:
        return {
            "code": preset["code"],
            "name": preset["name"],
            "permissions": list(preset["permissions"]),
        }
    return {"code": norm, "name": norm, "permissions": []}


def get_user_permissions(db: Session, user: User) -> Set[str]:
    info = resolve_role_info(db, user.role)
    return set(info["permissions"])


def get_allowed_cluster_ids(db: Session, user: User) -> Optional[Set[int]]:
    """Return None if user can access all clusters; otherwise return the explicit allowed cluster ID set."""
    norm_role = normalize_role_code(user.role)
    if norm_role == "super_admin":
        return None
    scope_type = (user.scope_type or "all").strip()
    if scope_type == "all":
        return None
    values = parse_json_list(user.scope_values_json)
    if scope_type == "instances":
        ids: Set[int] = set()
        for v in values:
            try:
                ids.add(int(v))
            except (TypeError, ValueError):
                continue
        return ids
    if scope_type == "groups":
        allowed_groups = {str(v).strip() for v in values if str(v).strip()}
        if not allowed_groups:
            return set()
        rows = db.query(LBCluster.id, LBCluster.environment).all()
        return {cid for cid, env in rows if (env or "").strip() in allowed_groups}
    return None


def check_cluster_scope(db: Session, user: User, cluster_id: int) -> None:
    allowed = get_allowed_cluster_ids(db, user)
    if allowed is not None and cluster_id not in allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="当前账号未授权访问或操作该负载均衡实例",
        )


def serialize_user_with_rbac(db: Session, user: User) -> Dict:
    info = resolve_role_info(db, user.role)
    return {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name,
        "role": info["code"],
        "role_name": info["name"],
        "permissions": info["permissions"],
        "scope_type": user.scope_type or "all",
        "scope_values": parse_json_list(user.scope_values_json),
        "is_active": user.is_active,
        "last_login_at": user.last_login_at.isoformat() if user.last_login_at else None,
        "created_at": user.created_at.isoformat() if user.created_at else None,
    }


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 210_000)
    return f"pbkdf2_sha256$210000${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iter_str, salt_hex, digest_hex = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iter_str))
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def create_access_token(user: User) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user.id),
        "username": user.username,
        "role": normalize_role_code(user.role),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=settings.jwt_expire_minutes)).timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm="HS256")


def decode_access_token(token: str) -> dict:
    try:
        return jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="登录会话已过期")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="无效的身份凭证")


def get_client_ip(request: Request) -> str:
    xff = request.headers.get("X-Forwarded-For")
    if xff:
        return xff.split(",")[0].strip()
    xri = request.headers.get("X-Real-IP")
    if xri:
        return xri.strip()
    return request.client.host if request.client else ""


def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
    token: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
) -> User:
    raw_token = credentials.credentials if credentials else token
    if not raw_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="请先登录控制台")
    payload = decode_access_token(raw_token)
    user = db.get(User, int(payload["sub"]))
    if not user or not user.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="账号不存在或已禁用")
    return user


def require_permissions(*required_perms: str) -> Callable:
    """Require the authenticated user to hold at least one of the listed permission codes."""

    def _dep(
        current_user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ) -> User:
        user_perms = get_user_permissions(db, current_user)
        if not any(p in user_perms for p in required_perms):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="当前账号角色缺少执行此操作的权限",
            )
        return current_user

    return _dep


def require_roles(*allowed_roles: str) -> Callable:
    """Legacy role dependency kept for compatibility; maps old role names cleanly."""
    normalized = {normalize_role_code(r) for r in allowed_roles}

    def _dep(current_user: User = Depends(get_current_user)) -> User:
        if normalize_role_code(current_user.role) not in normalized:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="当前账号角色无权执行此操作",
            )
        return current_user

    return _dep
