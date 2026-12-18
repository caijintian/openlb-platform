#!/usr/bin/env bash
set -euo pipefail

# Build a self-contained single-file Linux binary of OpenLB UI (frontend + backend + runtime)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) ARCH="$ARCH_RAW" ;;
esac

OUT_DIR="${ROOT_DIR}/dist"
WORK_DIR="${ROOT_DIR}/build/pyinstaller"
PKG_NAME="openlb-linux-${ARCH}"
STAGE_DIR="${WORK_DIR}/stage/${PKG_NAME}"

echo "[1/4] Building Web UI bundle into backend/static_dist..."
if [ ! -d "${ROOT_DIR}/backend/static_dist/assets" ] || [ "${FORCE_WEB_BUILD:-1}" = "1" ]; then
  pushd "${ROOT_DIR}/web" >/dev/null
  if [ ! -d node_modules ]; then
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  fi
  npm run build:backend
  popd >/dev/null
fi

echo "[2/4] Preparing Python build environment and PyInstaller..."
VENV_DIR="${ROOT_DIR}/backend/.build-venv"
if [ ! -x "${VENV_DIR}/bin/python" ]; then
  python3 -m venv "${VENV_DIR}"
fi
"${VENV_DIR}/bin/pip" install --upgrade pip >/dev/null
"${VENV_DIR}/bin/pip" install -r "${ROOT_DIR}/backend/requirements.txt" pyinstaller >/dev/null

echo "[3/4] Compiling standalone single-file Linux binary..."
rm -rf "${WORK_DIR}" "${STAGE_DIR}"
mkdir -p "${OUT_DIR}" "${STAGE_DIR}"

"${VENV_DIR}/bin/pyinstaller" \
  --noconfirm \
  --clean \
  --onefile \
  --name openlb \
  --distpath "${STAGE_DIR}" \
  --workpath "${WORK_DIR}/work" \
  --specpath "${WORK_DIR}" \
  --paths "${ROOT_DIR}/backend" \
  --add-data "${ROOT_DIR}/backend/static_dist:static_dist" \
  --collect-submodules app \
  --collect-submodules uvicorn \
  --collect-submodules apscheduler \
  --collect-submodules paramiko \
  --collect-submodules cryptography \
  --hidden-import sqlalchemy.dialects.sqlite \
  --hidden-import multipart \
  "${ROOT_DIR}/backend/openlb_cli.py"

cp -f "${ROOT_DIR}/.env.example" "${STAGE_DIR}/.env.example"
cp -f "${ROOT_DIR}/scripts/openlb.service" "${STAGE_DIR}/openlb.service"

echo "[4/4] Packaging tarball and SHA256 checksum..."
chmod +x "${STAGE_DIR}/openlb"
tar -C "${WORK_DIR}/stage" -czf "${OUT_DIR}/${PKG_NAME}.tar.gz" "${PKG_NAME}"
cp -f "${STAGE_DIR}/openlb" "${OUT_DIR}/openlb-linux-${ARCH}"
(cd "${OUT_DIR}" && sha256sum "${PKG_NAME}.tar.gz" "openlb-linux-${ARCH}" > checksums.txt)

echo "Done:"
ls -lh "${OUT_DIR}/${PKG_NAME}.tar.gz" "${OUT_DIR}/openlb-linux-${ARCH}"
