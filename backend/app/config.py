"""Application configuration loaded from environment variables."""

import os
from pathlib import Path


class Settings:
    def __init__(self) -> None:
        base_dir = Path(__file__).resolve().parent.parent
        self.data_dir = Path(os.getenv("DATA_DIR", str(base_dir / "data"))).resolve()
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
        self.default_admin_password = os.getenv("ADMIN_PASSWORD", "Admin@123456")

        self.static_dir = Path(
            os.getenv("STATIC_DIST_DIR", str(base_dir / "static_dist"))
        ).resolve()

        self.probe_interval_seconds = int(os.getenv("PROBE_INTERVAL_SECONDS", "60"))


settings = Settings()
