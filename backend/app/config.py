"""Application configuration loaded from environment variables and optional .env files."""

import os
from pathlib import Path
import sys


def _load_dotenv_file(env_path: Path) -> None:
    """Lightweight built-in .env parser so standalone binary works with zero external dotenv deps."""
    if not env_path.is_file():
        return
    try:
        for raw_ln in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            ln = raw_ln.strip()
            if not ln or ln.startswith("#") or "=" not in ln:
                continue
            k, v = ln.split("=", 1)
            key = k.strip()
            val = v.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except Exception:
        pass


class Settings:
    def __init__(self) -> None:
        is_frozen = bool(getattr(sys, "frozen", False))
        if is_frozen:
            exec_dir = Path(sys.executable).resolve().parent
            bundle_dir = Path(getattr(sys, "_MEIPASS", str(exec_dir))).resolve()
            explicit_env = os.getenv("OPENLB_ENV_FILE", "").strip()
            if explicit_env:
                _load_dotenv_file(Path(explicit_env))
            _load_dotenv_file(Path.cwd() / ".env")
            _load_dotenv_file(exec_dir / ".env")
            default_data_dir = exec_dir / "data"
            default_static_dir = bundle_dir / "static_dist"
        else:
            base_dir = Path(__file__).resolve().parent.parent
            explicit_env = os.getenv("OPENLB_ENV_FILE", "").strip()
            if explicit_env:
                _load_dotenv_file(Path(explicit_env))
            _load_dotenv_file(base_dir / ".env")
            _load_dotenv_file(base_dir.parent / ".env")
            default_data_dir = base_dir / "data"
            default_static_dir = base_dir / "static_dist"

        self.data_dir = Path(os.getenv("DATA_DIR", str(default_data_dir))).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)

        default_db = f"sqlite:///{(self.data_dir / 'openlb.db').as_posix()}"
        self.database_url = os.getenv("DATABASE_URL", default_db)

        self.master_key = os.getenv(
            "MASTER_KEY", "openlb-default-master-key-change-in-production-2026"
        )
        self.jwt_secret = os.getenv(
            "JWT_SECRET", "openlb-default-jwt-secret-change-in-production-2026"
        )
        self.jwt_expire_minutes = int(os.getenv("JWT_EXPIRE_MINUTES", "720"))

        self.default_admin_user = os.getenv("ADMIN_USERNAME", "admin")
        self.default_admin_password = os.getenv("ADMIN_PASSWORD", "admin")

        self.static_dir = Path(
            os.getenv("STATIC_DIST_DIR", str(default_static_dir))
        ).resolve()

        self.probe_interval_seconds = int(os.getenv("PROBE_INTERVAL_SECONDS", "60"))


settings = Settings()
