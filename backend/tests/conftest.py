"""Pytest fixtures for OpenLB control plane tests."""

import os
from pathlib import Path
import tempfile

import pytest

_TEMP_ROOT = Path(tempfile.mkdtemp(prefix="openlb_test_"))
(_TEMP_ROOT / "data").mkdir(parents=True, exist_ok=True)
os.environ["DATA_DIR"] = str(_TEMP_ROOT / "data")
os.environ["DATABASE_URL"] = f"sqlite:///{(_TEMP_ROOT / 'data' / 'test.db').as_posix()}"
os.environ["MASTER_KEY"] = "openlb-pytest-master-key-2026"
os.environ["JWT_SECRET"] = "openlb-pytest-jwt-secret-2026"
os.environ["ADMIN_USERNAME"] = "admin"
os.environ["ADMIN_PASSWORD"] = "admin"
os.environ["DISABLE_SCHEDULER"] = "1"

from fastapi.testclient import TestClient  # noqa: E402
from app.main import app  # noqa: E402


@pytest.fixture(scope="session")
def client():
    with TestClient(app) as tc:
        yield tc


@pytest.fixture(scope="session")
def admin_headers(client: TestClient) -> dict:
    resp = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "admin"},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}
