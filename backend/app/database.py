"""SQLAlchemy engine, session management, and non-destructive SQLite schema migrations."""

from sqlalchemy import create_engine, text
from sqlalchemy.orm import DeclarativeBase, sessionmaker

from .config import settings

connect_args = {"check_same_thread": False} if settings.database_url.startswith("sqlite") else {}
engine = create_engine(settings.database_url, connect_args=connect_args, future=True)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine, future=True)


class Base(DeclarativeBase):
    pass


def ensure_schema_migrations() -> None:
    """Safely add newly introduced columns on existing SQLite databases without losing any live records."""
    if not settings.database_url.startswith("sqlite"):
        return
    with engine.begin() as conn:
        user_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(users)")).fetchall()}
        if user_cols:
            if "scope_type" not in user_cols:
                conn.execute(text("ALTER TABLE users ADD COLUMN scope_type VARCHAR(32) DEFAULT 'all'"))
            if "scope_values_json" not in user_cols:
                conn.execute(text("ALTER TABLE users ADD COLUMN scope_values_json TEXT DEFAULT '[]'"))

        node_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(lb_nodes)")).fetchall()}
        if node_cols:
            if "in_mbps" not in node_cols:
                conn.execute(text("ALTER TABLE lb_nodes ADD COLUMN in_mbps FLOAT DEFAULT 0.0"))
            if "out_mbps" not in node_cols:
                conn.execute(text("ALTER TABLE lb_nodes ADD COLUMN out_mbps FLOAT DEFAULT 0.0"))


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
