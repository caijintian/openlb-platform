"""Standalone CLI entrypoint for OpenLB UI single-binary distribution."""

import argparse
import os
from pathlib import Path
import sys

import uvicorn

OPENLB_VERSION = "1.0.0"


def _apply_prestart_env(args: argparse.Namespace) -> None:
    """Apply CLI flags into environment variables before importing FastAPI/SQLAlchemy modules."""
    if args.env_file:
        os.environ["OPENLB_ENV_FILE"] = str(Path(args.env_file).resolve())
    if args.data_dir:
        os.environ["DATA_DIR"] = str(Path(args.data_dir).resolve())
    elif getattr(sys, "frozen", False) and "DATA_DIR" not in os.environ:
        os.environ["DATA_DIR"] = str(Path(sys.executable).resolve().parent / "data")


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="openlb",
        description="OpenLB UI Dual-Engine Load Balancer Control Plane",
    )
    parser.add_argument(
        "--host",
        default=os.getenv("OPENLB_HOST", "0.0.0.0"),
        help="HTTP listen host (default: 0.0.0.0)",
    )
    parser.add_argument(
        "-p",
        "--port",
        type=int,
        default=int(os.getenv("OPENLB_PORT", "8060")),
        help="HTTP listen port (default: 8060)",
    )
    parser.add_argument(
        "-d",
        "--data-dir",
        default="",
        help="Directory for SQLite database and persistent data (default: ./data beside binary)",
    )
    parser.add_argument(
        "-e",
        "--env-file",
        default="",
        help="Optional .env configuration file path",
    )
    parser.add_argument(
        "--log-level",
        default=os.getenv("OPENLB_LOG_LEVEL", "info"),
        choices=["critical", "error", "warning", "info", "debug"],
        help="Server log level (default: info)",
    )
    parser.add_argument(
        "-v",
        "--version",
        action="store_true",
        help="Print OpenLB UI version and exit",
    )

    args = parser.parse_args()
    if args.version:
        print(f"OpenLB UI v{OPENLB_VERSION}")
        return

    _apply_prestart_env(args)

    from app.main import app  # noqa: WPS433 — intentionally imported after env flags

    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        workers=1,
        log_level=args.log_level,
    )


if __name__ == "__main__":
    main()
