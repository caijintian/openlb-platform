"""Bootstrap built-in granular RBAC roles and default admin account (zero pre-populated clusters)."""

import json

from sqlalchemy.orm import Session

from ..config import settings
from ..models import Role, User
from ..security import BUILTIN_ROLES, LEGACY_ROLE_ALIASES, hash_password


def seed_initial_data(db: Session) -> None:
    """Ensure 6 built-in RBAC roles exist, migrate legacy role codes, and create default admin if missing."""
    # 1. Seed built-in roles idempotently
    for item in BUILTIN_ROLES:
        existing = db.query(Role).filter(Role.code == item["code"]).first()
        if not existing:
            db.add(
                Role(
                    code=item["code"],
                    name=item["name"],
                    description=item["description"],
                    is_builtin=True,
                    permissions_json=json.dumps(item["permissions"], ensure_ascii=False),
                )
            )
    db.commit()

    # 2. Migrate any legacy user role codes ('admin' -> 'super_admin', 'operator' -> 'sre_ops', 'viewer' -> 'auditor')
    changed = False
    for u in db.query(User).all():
        mapped = LEGACY_ROLE_ALIASES.get(u.role)
        if mapped:
            u.role = mapped
            changed = True
        if not u.scope_type:
            u.scope_type = "all"
            changed = True
        if not u.scope_values_json:
            u.scope_values_json = "[]"
            changed = True
    if changed:
        db.commit()

    # 3. Create initial super_admin account on empty DB (zero clusters/certs pre-seeded)
    if not db.query(User).filter(User.username == settings.default_admin_user).first():
        admin = User(
            username=settings.default_admin_user,
            display_name="系统管理员",
            password_hash=hash_password(settings.default_admin_password),
            role="super_admin",
            scope_type="all",
            scope_values_json="[]",
            is_active=True,
        )
        db.add(admin)
        db.commit()
