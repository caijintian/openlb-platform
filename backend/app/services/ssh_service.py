"""Agentless SSH/SFTP engine driver: probe, drift detection, Runtime Socket drain, atomic canary publish, rollback, cert sync, and log tailing."""

from datetime import datetime, timezone
import io
import json
import logging
import posixpath
import re
import threading
import time
from typing import Dict, List, Optional, Set, Tuple
import uuid

import paramiko
from sqlalchemy.orm import Session

from ..models import (
    BackendServer,
    ConfigSnapshot,
    Credential,
    LBCluster,
    LBNode,
    ListenerRoute,
    PortMetricSample,
    SSLCertificate,
    UpstreamPool,
)
from .cert_service import build_engine_cert_files
from .crypto_service import crypto_service
from .notify_service import dispatch_alert
from .renderer_service import (
    _safe_ident,
    build_unified_diff,
    merge_haproxy_managed_block,
    parse_existing_haproxy_cfg,
    parse_existing_nginx_conf,
    parse_keepalived_conf,
    render_haproxy_config,
    render_haproxy_managed_sections,
    render_keepalived_config,
    render_nginx_configs,
    render_nginx_stream_config,
    sha256_text,
)

logging.getLogger("paramiko").setLevel(logging.CRITICAL)

_COUNTER_LOCK = threading.Lock()
_DISCOVERY_LOCK = threading.Lock()
_COUNTER_CACHE: Dict[str, Tuple[float, int, int, int]] = {}


def _compute_delta_rates(
    cache_key: str, bin_bytes: int, bout_bytes: int, total_reqs: int = 0
) -> Tuple[float, float, int]:
    """Compute inbound Mbps, outbound Mbps, and delta QPS from monotonically increasing counters."""
    now_ts = time.monotonic()
    with _COUNTER_LOCK:
        prev = _COUNTER_CACHE.get(cache_key)
        _COUNTER_CACHE[cache_key] = (now_ts, bin_bytes, bout_bytes, total_reqs)
    if not prev:
        return 0.0, 0.0, 0
    dt = max(now_ts - prev[0], 0.5)
    d_in = max(0, bin_bytes - prev[1])
    d_out = max(0, bout_bytes - prev[2])
    d_req = max(0, total_reqs - prev[3])
    in_mbps = round((d_in * 8.0) / (dt * 1_000_000.0), 2)
    out_mbps = round((d_out * 8.0) / (dt * 1_000_000.0), 2)
    qps = int(round(d_req / dt))
    return in_mbps, out_mbps, qps


def _haproxy_socket_cmd(sock_path: str, payload: str) -> str:
    """Build portable shell command to query HAProxy Unix socket via socat, nc -U, or python3."""
    safe_sock = sock_path.replace("'", "")
    safe_payload = payload.replace("'", "")
    return (
        f"if command -v socat >/dev/null 2>&1; then "
        f"printf '%s\\n' '{safe_payload}' | socat stdio '{safe_sock}' 2>/dev/null; "
        f"elif nc -h 2>&1 | grep -q -- '-U'; then "
        f"printf '%s\\n' '{safe_payload}' | nc -U -w 2 '{safe_sock}' 2>/dev/null; "
        f"elif command -v python3 >/dev/null 2>&1; then "
        f"python3 -c \"import socket; s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); "
        f"s.settimeout(2); s.connect('{safe_sock}'); s.sendall(b'{safe_payload}\\n'); "
        f"chunks=[]; "
        f"exec('while True:\\n d=s.recv(65536)\\n if not d: break\\n chunks.append(d)'); "
        f"print(b''.join(chunks).decode('utf-8','replace'))\" 2>/dev/null; "
        f"fi || true"
    )


def resolve_node_auth(db: Session, node: LBNode) -> Dict[str, Optional[str]]:
    username = node.ssh_user or "root"
    password = None
    private_key = None
    passphrase = None

    if node.auth_method == "credential" and node.credential_id:
        cred = db.get(Credential, node.credential_id)
        if cred:
            if cred.username:
                username = cred.username
            if cred.cred_type == "ssh_password":
                password = crypto_service.decrypt(cred.secret_enc)
            elif cred.cred_type == "ssh_key":
                private_key = crypto_service.decrypt(cred.secret_enc)
                passphrase = crypto_service.decrypt(cred.passphrase_enc)
    elif node.auth_method == "password":
        password = crypto_service.decrypt(node.password_enc)
    elif node.auth_method == "key":
        private_key = crypto_service.decrypt(node.private_key_enc)

    return {
        "username": username,
        "password": password,
        "private_key": private_key,
        "passphrase": passphrase,
    }


def _load_pkey(key_text: str, passphrase: Optional[str]) -> paramiko.PKey:
    for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
        try:
            return cls.from_private_key(io.StringIO(key_text), password=passphrase)
        except Exception:
            continue
    raise ValueError("Unsupported or invalid SSH private key format")


def _connect_node(db: Session, node: LBNode, timeout: int = 6) -> paramiko.SSHClient:
    auth = resolve_node_auth(db, node)
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    kwargs: Dict = {
        "hostname": node.address,
        "port": node.ssh_port or 22,
        "username": auth["username"] or "root",
        "timeout": timeout,
        "banner_timeout": timeout,
        "auth_timeout": timeout,
        "look_for_keys": False,
        "allow_agent": False,
    }
    if auth["private_key"]:
        kwargs["pkey"] = _load_pkey(auth["private_key"], auth["passphrase"])
    elif auth["password"]:
        kwargs["password"] = auth["password"]
    else:
        kwargs["look_for_keys"] = True

    client.connect(**kwargs)
    return client


def _exec(client: paramiko.SSHClient, cmd: str, timeout: int = 12) -> Tuple[int, str, str]:
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    code = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", errors="replace")
    err = stderr.read().decode("utf-8", errors="replace")
    return code, out, err


def _sftp_write_text(client: paramiko.SSHClient, remote_path: str, content: str, mode: int = 0o644) -> None:
    parent = posixpath.dirname(remote_path)
    if parent:
        _exec(client, f"mkdir -p '{parent}'", timeout=6)
    sftp = client.open_sftp()
    try:
        with sftp.file(remote_path, "wb") as fp:
            fp.write(content.encode("utf-8"))
        sftp.chmod(remote_path, mode)
    finally:
        sftp.close()


def _parse_haproxy_stat_csv(
    csv_text: str,
) -> Tuple[int, int, int, Dict[str, Dict], Dict[Tuple[str, str], Dict]]:
    """Parse HAProxy `show stat` CSV into aggregate metrics, per-frontend stats, and per-server stats."""
    active_conns = 0
    req_rate = 0
    err_5xx = 0
    fe_stats: Dict[str, Dict] = {}
    srv_stats: Dict[Tuple[str, str], Dict] = {}

    headers: List[str] = []
    for raw_line in csv_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("# "):
            headers = [h.strip() for h in line[2:].split(",")]
            continue
        if not headers:
            continue
        cols = line.split(",")
        row = dict(zip(headers, cols))
        pxname = row.get("pxname", "")
        svname = row.get("svname", "")
        if svname == "FRONTEND":
            scur = int(row.get("scur") or 0)
            rate = int(row.get("req_rate") or row.get("rate") or 0)
            e5xx = int(row.get("hrsp_5xx") or 0)
            bin_b = int(row.get("bin") or 0)
            bout_b = int(row.get("bout") or 0)
            slim = int(row.get("slim") or 0)
            active_conns += scur
            req_rate += rate
            err_5xx += e5xx
            fe_stats[pxname] = {
                "scur": scur,
                "rate": rate,
                "err_5xx": e5xx,
                "bin": bin_b,
                "bout": bout_b,
                "slim": slim,
            }
        elif svname not in ("BACKEND", "FRONTEND", ""):
            srv_stats[(pxname, svname)] = {
                "status": row.get("status", "UNKNOWN"),
                "scur": int(row.get("scur") or 0),
                "check_duration": int(row.get("check_duration") or row.get("rtime") or 0),
                "check_status": row.get("check_status", ""),
                "weight": int(row.get("weight") or 0),
                "bin": int(row.get("bin") or 0),
                "bout": int(row.get("bout") or 0),
            }
    return active_conns, req_rate, err_5xx, fe_stats, srv_stats


def _parse_proc_net_dev(text: str) -> Tuple[int, int]:
    """Sum rx_bytes and tx_bytes across non-loopback interfaces from /proc/net/dev."""
    rx_total = 0
    tx_total = 0
    for line in text.splitlines():
        if ":" not in line:
            continue
        iface, rest = line.split(":", 1)
        iface = iface.strip()
        if iface in ("lo", "") or iface.startswith("docker") or iface.startswith("veth"):
            continue
        parts = rest.split()
        if len(parts) >= 9:
            try:
                rx_total += int(parts[0])
                tx_total += int(parts[8])
            except ValueError:
                continue
    return rx_total, tx_total


def _parse_ss_port_conns(text: str) -> Dict[int, int]:
    """Count established TCP connections grouped by local bind port from `ss -Htan state established`."""
    counts: Dict[int, int] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        local_addr = parts[3]
        m = re.search(r":(\d+)$", local_addr)
        if m:
            port = int(m.group(1))
            counts[port] = counts.get(port, 0) + 1
    return counts


def _record_port_samples(
    db: Session,
    cluster: LBCluster,
    node: LBNode,
    now: datetime,
    fe_stats: Dict[str, Dict],
    node_in_mbps: float,
    node_out_mbps: float,
    node_qps: int,
    node_conns: int,
    node_err_5xx: int,
    port_conns_map: Dict[int, int],
) -> None:
    """Persist per-listener port load/bandwidth samples for real-time & time-series charts."""
    listeners = db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).all()
    if not listeners:
        return

    # Only record from master/standalone or first online node to avoid double-counting backup nodes
    if node.role == "backup" and any(
        n.role == "master" and n.status == "online" for n in cluster.nodes if n.id != node.id
    ):
        return

    if cluster.engine == "haproxy" and fe_stats:
        for lr in listeners:
            key_a = f"fe_{_safe_ident(lr.name)}"
            st = fe_stats.get(key_a) or fe_stats.get(lr.name)
            if not st:
                # Fallback match by port suffix in frontend name
                for px, pval in fe_stats.items():
                    if str(lr.bind_port) in px:
                        st = pval
                        break
            if st:
                in_m, out_m, _ = _compute_delta_rates(
                    f"hap:{node.id}:{lr.id}", st["bin"], st["bout"], 0
                )
                scur = st["scur"]
                slim = st["slim"] or 2000
                load_pct = min(100, int(round((scur / max(slim, 1)) * 100)))
                if load_pct == 0 and (in_m + out_m) > 0:
                    load_pct = min(100, max(1, int(round((in_m + out_m) / 2.0))))
                db.add(
                    PortMetricSample(
                        cluster_id=cluster.id,
                        listener_id=lr.id,
                        listener_name=lr.name,
                        bind_port=lr.bind_port,
                        protocol=lr.protocol,
                        in_mbps=in_m,
                        out_mbps=out_m,
                        qps=st["rate"],
                        active_conns=scur,
                        err_5xx=st["err_5xx"],
                        load_pct=load_pct,
                        sampled_at=now,
                    )
                )
                continue

            # Fallback zero/socket-unmatched sample
            p_conns = port_conns_map.get(lr.bind_port, 0)
            db.add(
                PortMetricSample(
                    cluster_id=cluster.id,
                    listener_id=lr.id,
                    listener_name=lr.name,
                    bind_port=lr.bind_port,
                    protocol=lr.protocol,
                    in_mbps=0.0,
                    out_mbps=0.0,
                    qps=0,
                    active_conns=p_conns,
                    err_5xx=0,
                    load_pct=min(100, int(round(p_conns / 20.0))) if p_conns > 0 else 0,
                    sampled_at=now,
                )
            )
    else:
        # Distribute node bandwidth proportionally across active listener ports by connection count
        total_port_conns = sum(port_conns_map.get(lr.bind_port, 0) for lr in listeners)
        n_count = max(len(listeners), 1)
        for lr in listeners:
            p_conns = port_conns_map.get(lr.bind_port, 0)
            ratio = (p_conns / total_port_conns) if total_port_conns > 0 else (1.0 / n_count)
            in_m = round(node_in_mbps * ratio, 2)
            out_m = round(node_out_mbps * ratio, 2)
            qps_v = int(round(node_qps * ratio))
            conns_v = p_conns if total_port_conns > 0 else int(round(node_conns * ratio))
            load_pct = min(100, max(int(round(conns_v / 20.0)), int(round((in_m + out_m) / 2.5))))
            db.add(
                PortMetricSample(
                    cluster_id=cluster.id,
                    listener_id=lr.id,
                    listener_name=lr.name,
                    bind_port=lr.bind_port,
                    protocol=lr.protocol,
                    in_mbps=in_m,
                    out_mbps=out_m,
                    qps=qps_v,
                    active_conns=conns_v,
                    err_5xx=int(round(node_err_5xx * ratio)),
                    load_pct=load_pct,
                    sampled_at=now,
                )
            )


def _parse_nginx_stub_status(text: str) -> Tuple[int, int]:
    active = 0
    reqs = 0
    m_act = re.search(r"Active connections:\s*(\d+)", text)
    if m_act:
        active = int(m_act.group(1))
    m_req = re.search(r"^\s*(\d+)\s+(\d+)\s+(\d+)\s*$", text, re.MULTILINE)
    if m_req:
        reqs = int(m_req.group(3))
    return active, reqs


def format_clean_engine_version(engine: str, raw_ver: str) -> str:
    """Normalize verbose CLI version banners into clean display strings and strip shell errors."""
    txt = (raw_ver or "").strip()
    if not txt or "command not found" in txt.lower() or "no such file" in txt.lower():
        return ""
    if engine == "haproxy":
        m = re.search(r"HA-?Proxy\s+version\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)", txt, re.IGNORECASE)
        if m:
            return f"HAProxy {m.group(1)}"
    else:
        m_or = re.search(r"openresty/([0-9]+\.[0-9]+(?:\.[0-9.]+)?)", txt, re.IGNORECASE)
        if m_or:
            return f"OpenResty {m_or.group(1)}"
        m_tg = re.search(r"Tengine/([0-9]+\.[0-9]+(?:\.[0-9.]+)?)", txt, re.IGNORECASE)
        if m_tg:
            return f"Tengine {m_tg.group(1)}"
        m_ng = re.search(r"nginx/([0-9]+\.[0-9]+(?:\.[0-9]+)?)", txt, re.IGNORECASE)
        if m_ng:
            return f"Nginx {m_ng.group(1)}"
    first_ln = txt.splitlines()[0].strip()
    return first_ln[:80]


def _discover_remote_engine_env(client: paramiko.SSHClient, engine: str) -> Dict[str, str]:
    """Universal remote binary, config path, version, and service state auto-detector (works outside default $PATH)."""
    if engine == "haproxy":
        script = r"""
HAP_BIN=""
for p in $(pgrep -x haproxy 2>/dev/null); do
  exe=$(readlink -f /proc/$p/exe 2>/dev/null || true)
  if [ -n "$exe" ] && [ -x "$exe" ]; then HAP_BIN="$exe"; break; fi
done
if [ -z "$HAP_BIN" ]; then
  HAP_BIN=$(systemctl cat haproxy 2>/dev/null | sed -n 's/^ExecStart=[-@]*\([^ ;]*haproxy\).*/\1/p' | head -n 1)
fi
if [ -z "$HAP_BIN" ] || [ ! -x "$HAP_BIN" ]; then
  for c in "$(command -v haproxy 2>/dev/null)" /usr/sbin/haproxy /usr/local/sbin/haproxy /usr/local/haproxy/sbin/haproxy /opt/haproxy/sbin/haproxy /apps/haproxy/sbin/haproxy; do
    if [ -n "$c" ] && [ -x "$c" ]; then HAP_BIN="$c"; break; fi
  done
fi
ACTIVE=0
if systemctl is-active haproxy 2>/dev/null | grep -qx active || pgrep -x haproxy >/dev/null 2>&1; then
  ACTIVE=1
fi
MAIN_CFG=""
for p in $(pgrep -x haproxy 2>/dev/null); do
  cmd=$(tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | awk 'prev=="-f"{print; exit} {prev=$0}')
  if [ -n "$cmd" ] && [ -f "$cmd" ]; then MAIN_CFG="$cmd"; break; fi
done
if [ -z "$MAIN_CFG" ]; then
  for cf in /etc/haproxy/haproxy.cfg /usr/local/haproxy/conf/haproxy.cfg /usr/local/etc/haproxy/haproxy.cfg; do
    if [ -f "$cf" ]; then MAIN_CFG="$cf"; break; fi
  done
fi
[ -z "$MAIN_CFG" ] && MAIN_CFG="/etc/haproxy/haproxy.cfg"
VER=""
if [ -n "$HAP_BIN" ] && [ -x "$HAP_BIN" ]; then
  VER=$("$HAP_BIN" -v 2>&1 | head -n 1)
fi
OTHER_ACTIVE=0
if systemctl is-active nginx 2>/dev/null | grep -qx active || pgrep -x nginx >/dev/null 2>&1; then
  OTHER_ACTIVE=1
fi
echo "BIN=$HAP_BIN"
echo "ACTIVE=$ACTIVE"
echo "MAIN_CFG=$MAIN_CFG"
echo "VER=$VER"
echo "OTHER_ACTIVE=$OTHER_ACTIVE"
"""
    else:
        script = r"""
NGX_BIN=""
for p in $(pgrep -f 'nginx: master' 2>/dev/null) $(pgrep -x nginx 2>/dev/null); do
  exe=$(readlink -f /proc/$p/exe 2>/dev/null || true)
  if [ -n "$exe" ] && [ -x "$exe" ]; then NGX_BIN="$exe"; break; fi
done
if [ -z "$NGX_BIN" ]; then
  NGX_BIN=$(ps -eo args 2>/dev/null | awk '/nginx: master process/ {for(i=1;i<=NF;i++) if ($i ~ /nginx$/) {print $i; exit}}')
fi
if [ -z "$NGX_BIN" ] || [ ! -x "$NGX_BIN" ]; then
  NGX_BIN=$(systemctl cat nginx openresty 2>/dev/null | sed -n 's/^ExecStart=[-@]*\([^ ;]*nginx\).*/\1/p' | head -n 1)
fi
if [ -z "$NGX_BIN" ] || [ ! -x "$NGX_BIN" ]; then
  for c in "$(command -v nginx 2>/dev/null)" /usr/sbin/nginx /usr/local/nginx/sbin/nginx /usr/local/openresty/nginx/sbin/nginx /usr/local/tengine/sbin/nginx /opt/nginx/sbin/nginx /apps/nginx/sbin/nginx /data/nginx/sbin/nginx; do
    if [ -n "$c" ] && [ -x "$c" ]; then NGX_BIN="$c"; break; fi
  done
fi
ACTIVE=0
if systemctl is-active nginx 2>/dev/null | grep -qx active || systemctl is-active openresty 2>/dev/null | grep -qx active || pgrep -x nginx >/dev/null 2>&1; then
  ACTIVE=1
fi
MAIN_CFG=""
for p in $(pgrep -f 'nginx: master' 2>/dev/null) $(pgrep -x nginx 2>/dev/null); do
  cmd=$(tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | awk 'prev=="-c"{print; exit} {prev=$0}')
  if [ -n "$cmd" ] && [ -f "$cmd" ]; then MAIN_CFG="$cmd"; break; fi
done
VER=""
HAS_STREAM=0
PREFIX_DIR=""
if [ -n "$NGX_BIN" ] && [ -x "$NGX_BIN" ]; then
  V_ALL=$("$NGX_BIN" -V 2>&1)
  VER=$(printf '%s\n' "$V_ALL" | grep -i 'version:' | head -n 1)
  if printf '%s\n' "$V_ALL" | grep -q -- '--with-stream'; then HAS_STREAM=1; fi
  PREFIX_DIR=$(printf '%s\n' "$V_ALL" | sed -n 's/.*--prefix=\([^ ]*\).*/\1/p' | head -n 1)
  if [ -z "$MAIN_CFG" ]; then
    CONF_ARG=$(printf '%s\n' "$V_ALL" | sed -n 's/.*--conf-path=\([^ ]*\).*/\1/p' | head -n 1)
    if [ -n "$CONF_ARG" ] && [ -f "$CONF_ARG" ]; then MAIN_CFG="$CONF_ARG"; fi
  fi
  if [ -z "$MAIN_CFG" ]; then
    MAIN_CFG=$("$NGX_BIN" -t 2>&1 | sed -n 's/.*configuration file \([^ ]*\) syntax.*/\1/p' | head -n 1)
  fi
fi
if [ -z "$MAIN_CFG" ]; then
  for cf in /usr/local/nginx/conf/nginx.conf /etc/nginx/nginx.conf /usr/local/openresty/nginx/conf/nginx.conf; do
    if [ -f "$cf" ]; then MAIN_CFG="$cf"; break; fi
  done
fi
[ -z "$MAIN_CFG" ] && MAIN_CFG="/etc/nginx/nginx.conf"
if [ -z "$PREFIX_DIR" ]; then
  PREFIX_DIR=$(dirname "$(dirname "$MAIN_CFG")")
fi
OTHER_ACTIVE=0
if systemctl is-active haproxy 2>/dev/null | grep -qx active || pgrep -x haproxy >/dev/null 2>&1; then
  OTHER_ACTIVE=1
fi
echo "BIN=$NGX_BIN"
echo "ACTIVE=$ACTIVE"
echo "MAIN_CFG=$MAIN_CFG"
echo "PREFIX=$PREFIX_DIR"
echo "HAS_STREAM=$HAS_STREAM"
echo "VER=$VER"
echo "OTHER_ACTIVE=$OTHER_ACTIVE"
"""
    _, out, _ = _exec(client, script, timeout=8)
    info: Dict[str, str] = {}
    for ln in out.splitlines():
        if "=" in ln:
            k, v = ln.split("=", 1)
            info[k.strip()] = v.strip()
    return info


def detect_nginx_include_dirs(
    main_cfg_path: str, main_cfg_text: str, prefix_dir: str = ""
) -> Tuple[str, str, bool, bool]:
    """Parse nginx.conf top-level http{} and stream{} blocks to locate exact modular *.conf include dirs."""
    conf_base = posixpath.dirname(main_cfg_path or "/etc/nginx/nginx.conf")
    root_base = prefix_dir or posixpath.dirname(conf_base)
    skip_tokens = ("mime.types", "fastcgi", "uwsgi", "scgi", "koi-", "win-utf", "proxy_params")

    http_inc_dir = ""
    stream_inc_dir = ""
    has_http_inc = False
    has_stream_inc = False

    current_top = ""
    pending_top = ""
    depth = 0

    for raw_ln in (main_cfg_text or "").splitlines():
        ln = raw_ln.split("#", 1)[0].strip()
        if not ln:
            continue
        if depth == 0:
            m_blk = re.match(r"^(http|stream|events|mail)\b", ln)
            if m_blk:
                pending_top = m_blk.group(1)

        if depth == 1 and current_top in ("http", "stream"):
            for m_inc in re.finditer(r"\binclude\s+([^;]+);", ln):
                pat = m_inc.group(1).strip().strip("\"'")
                if any(tok in pat for tok in skip_tokens):
                    continue
                if pat.endswith("*.conf"):
                    raw_dir = pat[: -len("*.conf")].rstrip("/") or "."
                    if not posixpath.isabs(raw_dir):
                        cand1 = posixpath.normpath(posixpath.join(conf_base, raw_dir))
                        cand2 = posixpath.normpath(posixpath.join(root_base, raw_dir))
                        inc_dir = cand1 if not raw_dir.startswith("conf.d") or main_cfg_path.startswith("/etc/") else cand1
                        if raw_dir == "conf.d" and not main_cfg_path.startswith("/etc/") and root_base != conf_base:
                            # Nginx resolves relative includes against conf_base (dirname of nginx.conf)
                            inc_dir = cand1
                        else:
                            inc_dir = cand1
                        _ = cand2
                    else:
                        inc_dir = posixpath.normpath(raw_dir)
                    if current_top == "http" and not http_inc_dir:
                        http_inc_dir = inc_dir
                        has_http_inc = True
                    elif current_top == "stream" and not stream_inc_dir:
                        stream_inc_dir = inc_dir
                        has_stream_inc = True

        opens = ln.count("{")
        closes = ln.count("}")
        if depth == 0 and opens > 0 and pending_top:
            current_top = pending_top
            pending_top = ""
        depth = max(0, depth + opens - closes)
        if depth == 0:
            current_top = ""
            pending_top = ""

    if not http_inc_dir:
        if main_cfg_path.startswith("/etc/nginx"):
            http_inc_dir = "/etc/nginx/conf.d"
        else:
            http_inc_dir = posixpath.normpath(posixpath.join(root_base, "conf.d"))
    if not stream_inc_dir:
        stream_inc_dir = posixpath.normpath(posixpath.join(http_inc_dir, "stream"))

    return http_inc_dir, stream_inc_dir, has_http_inc, has_stream_inc


def rewrite_nginx_upstream_block(
    cfg_text: str, upstream_name: str, servers: List[BackendServer]
) -> Tuple[str, bool]:
    """Non-destructively update server weight/backup/down lines inside an existing Nginx upstream block."""
    if not cfg_text or not upstream_name:
        return cfg_text, False

    m_head = re.search(
        rf"(^\s*upstream\s+{re.escape(upstream_name)}\s*\{{)",
        cfg_text,
        re.MULTILINE,
    )
    if not m_head:
        return cfg_text, False

    brace_open_idx = cfg_text.find("{", m_head.start())
    if brace_open_idx < 0:
        return cfg_text, False

    depth = 0
    brace_close_idx = -1
    for idx in range(brace_open_idx, len(cfg_text)):
        ch = cfg_text[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                brace_close_idx = idx
                break
    if brace_close_idx < 0:
        return cfg_text, False

    inner = cfg_text[brace_open_idx + 1 : brace_close_idx]
    preserved_directives: List[str] = []
    existing_extra_by_ep: Dict[str, List[str]] = {}

    for raw_ln in inner.splitlines():
        stripped = raw_ln.strip()
        if not stripped:
            continue
        if stripped.startswith("#"):
            preserved_directives.append(f"    {stripped}")
            continue
        m_srv = re.match(r"^server\s+([^\s;]+)\s*([^;]*);", stripped)
        if m_srv:
            ep = m_srv.group(1).strip()
            rest_tokens = m_srv.group(2).split()
            extras = [
                t
                for t in rest_tokens
                if not t.startswith("weight=") and t not in ("down", "backup")
            ]
            existing_extra_by_ep[ep] = extras
        else:
            preserved_directives.append(f"    {stripped}")

    new_lines: List[str] = list(preserved_directives)
    for srv in servers:
        ep = f"{srv.address}:{srv.port}"
        flags = [f"weight={max(1, int(srv.weight or 1))}"]
        extras = existing_extra_by_ep.get(ep, [])
        if extras:
            flags.extend(extras)
        if srv.is_backup:
            flags.append("backup")
        if srv.state in ("maint", "drain"):
            flags.append("down")
        new_lines.append(f"    server {ep} {' '.join(flags)};")

    rebuilt_inner = "\n" + "\n".join(new_lines) + "\n"
    updated_cfg = cfg_text[: brace_open_idx + 1] + rebuilt_inner + cfg_text[brace_close_idx:]
    return updated_cfg, (updated_cfg != cfg_text)


def _fetch_remote_lb_bundle(
    client: paramiko.SSHClient,
    engine: str,
    node: LBNode,
    env_info: Optional[Dict[str, str]] = None,
) -> Tuple[str, str]:
    """Fetch primary config (for SHA256) and full expanded config (including conf.d / stream) + auto-fix paths."""
    env = env_info or _discover_remote_engine_env(client, engine)
    if engine == "haproxy":
        detected_main = env.get("MAIN_CFG") or "/etc/haproxy/haproxy.cfg"
        if (not node.config_path or node.config_path == "/etc/haproxy/haproxy.cfg") and detected_main:
            node.config_path = detected_main
        cfg_file = node.config_path or detected_main
        _, primary_cfg, _ = _exec(client, f"cat '{cfg_file}' 2>/dev/null || true", timeout=8)
        extra_files, _, _ = _discover_haproxy_extra_files(client, cfg_file)
        extra_glob_cmd = (
            "for f in /etc/haproxy/conf.d/*.cfg /etc/haproxy/conf.d/*.conf; do "
            "[ -f \"$f\" ] && printf '\\n# --- FILE: %s ---\\n' \"$f\" && cat \"$f\"; "
            "done 2>/dev/null || true"
        )
        _, extra_cfg, _ = _exec(client, extra_glob_cmd, timeout=8)
        extra_parts = [primary_cfg or "", extra_cfg or ""]
        for ef in extra_files:
            if not ef.startswith("/etc/haproxy/conf.d/"):
                _, raw_ef, _ = _exec(client, f"cat '{ef}' 2>/dev/null || true", timeout=5)
                if raw_ef.strip():
                    extra_parts.append(raw_ef)
        full_cfg = "\n".join(extra_parts)

        # Auto-detect active HAProxy Unix admin socket from config or well-known paths
        detected_sock = ""
        for raw_ln in full_cfg.splitlines():
            ln = raw_ln.strip()
            if not ln or ln.startswith("#"):
                continue
            m_sk = re.match(r"^stats\s+socket\s+(\S+)", ln)
            if m_sk and m_sk.group(1).startswith("/"):
                detected_sock = m_sk.group(1)
                break
        check_sock_cmd = (
            f"for s in '{node.admin_socket}' '{detected_sock}' /var/lib/haproxy/haproxy.sock "
            f"/run/haproxy/admin.sock /var/run/haproxy.sock; do "
            f"[ -n \"$s\" ] && [ -S \"$s\" ] && echo \"$s\" && break; done 2>/dev/null || true"
        )
        _, found_sock, _ = _exec(client, check_sock_cmd, timeout=5)
        real_sock = found_sock.strip().splitlines()[0].strip() if found_sock.strip() else ""
        if real_sock and real_sock != node.admin_socket:
            node.admin_socket = real_sock
        return primary_cfg, full_cfg

    # Nginx: use discovered running nginx.conf & prefix to auto-align conf.d / stream / status endpoints
    main_cfg_path = env.get("MAIN_CFG") or "/etc/nginx/nginx.conf"
    prefix_dir = env.get("PREFIX") or posixpath.dirname(posixpath.dirname(main_cfg_path))
    _, main_cfg_raw, _ = _exec(client, f"cat '{main_cfg_path}' 2>/dev/null || true", timeout=6)
    http_inc_dir, stream_inc_dir, _, _ = detect_nginx_include_dirs(
        main_cfg_path, main_cfg_raw, prefix_dir
    )

    if not node.snippets_dir or (
        node.snippets_dir == "/etc/nginx/conf.d" and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.snippets_dir = http_inc_dir
    if not node.config_path or (
        node.config_path == "/etc/nginx/conf.d/openlb_routes.conf"
        and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.config_path = posixpath.join(node.snippets_dir, "openlb_routes.conf")

    cfg_target = node.config_path or main_cfg_path
    _, primary_cfg, _ = _exec(
        client,
        f"if [ -f '{cfg_target}' ]; then cat '{cfg_target}'; else cat '{main_cfg_path}'; fi 2>/dev/null || true",
        timeout=8,
    )

    # Expand main nginx.conf with included http & stream conf files in-place (with POSIX sh fallback if python3 absent)
    sh_fallback = (
        f"(cat '{main_cfg_path}' 2>/dev/null; "
        f"printf '\\nhttp {{\\n'; for f in '{http_inc_dir}'/*.conf; do [ -f \"$f\" ] && cat \"$f\" && printf '\\n'; done; printf '}}\\n'; "
        f"if [ -d '{stream_inc_dir}' ]; then printf '\\nstream {{\\n'; for f in '{stream_inc_dir}'/*.conf; do [ -f \"$f\" ] && cat \"$f\" && printf '\\n'; done; printf '}}\\n'; fi) 2>/dev/null || true"
    )
    expand_py = f"""python3 -c '
import glob, os, re
main_p = {json.dumps(main_cfg_path)}
if not os.path.isfile(main_p):
    raise SystemExit(1)
base_d = os.path.dirname(main_p)
root_d = {json.dumps(prefix_dir)} or os.path.dirname(base_d)
txt = open(main_p, encoding="utf-8", errors="replace").read()
skip = ("mime.types", "fastcgi", "uwsgi", "scgi", "koi-", "win-utf")
def repl(m):
    pat = m.group(1).strip().strip("\\"\\x27")
    if any(k in pat for k in skip):
        return ""
    if not os.path.isabs(pat):
        c1 = os.path.join(base_d, pat)
        c2 = os.path.join(root_d, pat)
        pat = c1 if glob.glob(c1) else c2
    out = []
    for fp in sorted(glob.glob(pat)):
        if os.path.isfile(fp) and not fp.endswith(".bak"):
            out.append(open(fp, encoding="utf-8", errors="replace").read())
    return "\\n".join(out)
print(re.sub(r"\\binclude\\s+([^;]+);", repl, txt))
' 2>/dev/null || {sh_fallback}"""
    _, full_cfg, _ = _exec(client, expand_py, timeout=10)
    if "vhost_traffic_status" in full_cfg and node.stub_status_url == "http://127.0.0.1/nginx_status":
        node.stub_status_url = "http://127.0.0.1/status/format/json"
    return primary_cfg, full_cfg


def _auto_detect_keepalived_and_vip(
    client: paramiko.SSHClient,
    cluster: LBCluster,
    node: LBNode,
    ip_out: str,
) -> bool:
    """Auto-detect Keepalived VIP/VRID/interface/priority across standard & custom paths and live NICs."""
    ka_discover_cmd = r"""
KA_CFG=""
for p in $(pgrep -x keepalived 2>/dev/null); do
  cmd=$(tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | awk 'prev=="-f" || prev=="--use-file"{print; exit} {prev=$0}')
  if [ -n "$cmd" ] && [ -f "$cmd" ]; then KA_CFG="$cmd"; break; fi
done
if [ -z "$KA_CFG" ]; then
  for cf in /etc/keepalived/keepalived.conf /usr/local/keepalived/etc/keepalived/keepalived.conf /usr/local/etc/keepalived/keepalived.conf; do
    if [ -f "$cf" ]; then KA_CFG="$cf"; break; fi
  done
fi
[ -n "$KA_CFG" ] && cat "$KA_CFG" 2>/dev/null || true
"""
    _, ka_raw, _ = _exec(client, ka_discover_cmd, timeout=5)
    ka = parse_keepalived_conf(ka_raw) if ka_raw.strip() else None
    if ka:
        node.vrrp_priority = ka["vrrp_priority"]
        if not cluster.vip_address:
            cluster.keepalived_enabled = True
            cluster.vip_address = ka["vip_address"]
            cluster.vip_cidr = ka["vip_cidr"]
            cluster.vrrp_router_id = ka["vrrp_router_id"]
            cluster.vrrp_interface = ka["vrrp_interface"]
        elif ka["vip_address"] == cluster.vip_address:
            cluster.keepalived_enabled = True
            if cluster.vrrp_interface in ("", "eth0") and ka["vrrp_interface"]:
                cluster.vrrp_interface = ka["vrrp_interface"]
            if ka["vrrp_router_id"]:
                cluster.vrrp_router_id = ka["vrrp_router_id"]
    elif not cluster.vip_address and ip_out:
        # Fallback: scan `ip -o -4 addr show` for secondary VIP or extra IP mounted on node's primary NIC
        primary_iface = ""
        parsed_ips: List[Tuple[str, str, int, bool]] = []
        for ln in ip_out.splitlines():
            m_ip = re.search(r"^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)/(\d+)", ln.strip())
            if not m_ip:
                continue
            iface, addr, cidr = m_ip.group(1), m_ip.group(2), int(m_ip.group(3))
            if iface.startswith(("lo", "docker", "veth", "br-", "cni", "flannel", "calico", "virbr")):
                continue
            is_sec = " secondary " in f" {ln} "
            parsed_ips.append((iface, addr, cidr, is_sec))
            if addr == node.address:
                primary_iface = iface

        for iface, sec_ip, sec_cidr, is_sec in parsed_ips:
            if sec_ip != node.address and (is_sec or (primary_iface and iface == primary_iface)):
                cluster.keepalived_enabled = True
                cluster.vip_address = sec_ip
                cluster.vip_cidr = sec_cidr
                cluster.vrrp_interface = iface
                break

    holds_vip = False
    if cluster.keepalived_enabled and cluster.vip_address and ip_out:
        holds_vip = bool(
            re.search(rf"\binet\s+{re.escape(cluster.vip_address)}(?:/\d+)?\b", ip_out)
        )

    if holds_vip:
        node.role = "master"
    elif ka:
        node.role = ka["role"]
    elif cluster.keepalived_enabled and cluster.vip_address:
        node.role = "backup"
    else:
        node.role = "standalone"

    return holds_vip


def reconcile_cluster_ha_state(db: Session, cluster_id: int) -> None:
    """Reconcile master/backup/standalone roles and VIP ownership consistently across all nodes in a cluster."""
    cluster = db.get(LBCluster, cluster_id)
    if not cluster:
        return
    nodes = (
        db.query(LBNode)
        .filter(LBNode.cluster_id == cluster_id)
        .order_by(LBNode.id.asc())
        .all()
    )
    if not nodes:
        return

    for n in nodes:
        if n.status == "offline":
            n.vip_holder = False

    if cluster.keepalived_enabled and cluster.vip_address:
        holders = [n for n in nodes if n.vip_holder and n.status != "offline"]
        if holders:
            active_master = sorted(
                holders, key=lambda n: (-int(n.vrrp_priority or 0), n.id)
            )[0]
            for n in nodes:
                if n.id == active_master.id:
                    n.role = "master"
                    n.vip_holder = True
                else:
                    n.role = "backup"
                    if len(holders) > 1:
                        n.vip_holder = False
        else:
            # No node currently holds the VIP on its NIC; keep highest-priority node as nominal master (vip_holder=False)
            nominal = sorted(
                nodes,
                key=lambda n: (
                    0 if n.status == "online" else 1,
                    -int(n.vrrp_priority or 0),
                    n.id,
                ),
            )[0]
            for n in nodes:
                n.vip_holder = False
                n.role = "master" if n.id == nominal.id else "backup"
    else:
        for n in nodes:
            n.vip_holder = False
            n.role = "standalone"

    db.commit()


def sync_discovered_routing(db: Session, cluster: LBCluster, raw_config: str) -> Dict[str, int]:
    """Idempotently merge discovered pools, backend servers, and listeners from raw HAProxy/Nginx config."""
    if not raw_config or not raw_config.strip():
        return {"created_pools": 0, "created_servers": 0, "created_listeners": 0}

    existing_pools = {
        p.name: p
        for p in db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).all()
    }
    existing_listeners = (
        db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).all()
    )
    existing_lr_keys = {(lr.bind_port, lr.name) for lr in existing_listeners}
    existing_lr_ports = {lr.bind_port: lr for lr in existing_listeners}

    created_pools = 0
    created_servers = 0
    created_listeners = 0

    if cluster.engine == "haproxy":
        parsed = parse_existing_haproxy_cfg(raw_config)
        for be in parsed["backends"]:
            pool = existing_pools.get(be["name"])
            if not pool:
                algo = (
                    be["balance"]
                    if be["balance"] in ("roundrobin", "leastconn", "source", "uri")
                    else "roundrobin"
                )
                pool = UpstreamPool(
                    cluster_id=cluster.id,
                    name=be["name"],
                    protocol=be["protocol"],
                    balance_algo=algo,
                    health_check_type="tcp" if be["protocol"] == "tcp" else "http",
                )
                db.add(pool)
                db.flush()
                existing_pools[pool.name] = pool
                created_pools += 1

            cur_srvs = {
                (s.address, s.port)
                for s in db.query(BackendServer).filter(BackendServer.pool_id == pool.id).all()
            }
            for srv in be["servers"]:
                if (srv["address"], srv["port"]) not in cur_srvs:
                    db.add(
                        BackendServer(
                            pool_id=pool.id,
                            name=srv["name"],
                            address=srv["address"],
                            port=srv["port"],
                            weight=max(0, min(256, int(srv["weight"]))),
                            state=srv["state"],
                            is_backup=srv["is_backup"],
                        )
                    )
                    cur_srvs.add((srv["address"], srv["port"]))
                    created_servers += 1

        for fe in parsed["frontends"]:
            b_port = int(fe["bind_port"])
            if (b_port, fe["name"]) in existing_lr_keys or b_port in existing_lr_ports:
                existing_lr = existing_lr_ports.get(b_port)
                target_pool = existing_pools.get(fe.get("default_backend", ""))
                if existing_lr and not existing_lr.default_pool_id and target_pool:
                    existing_lr.default_pool_id = target_pool.id
                continue
            target_pool = existing_pools.get(fe.get("default_backend", ""))
            lr = ListenerRoute(
                cluster_id=cluster.id,
                name=fe["name"],
                protocol=fe["protocol"],
                bind_address=fe.get("bind_address", "0.0.0.0"),
                bind_port=b_port,
                default_pool_id=target_pool.id if target_pool else None,
                enabled=True,
            )
            db.add(lr)
            existing_lr_keys.add((b_port, fe["name"]))
            existing_lr_ports[b_port] = lr
            created_listeners += 1
    else:
        parsed = parse_existing_nginx_conf(raw_config)
        for up in parsed["upstreams"]:
            pool = existing_pools.get(up["name"])
            if not pool:
                proto = up.get("protocol", "http")
                pool = UpstreamPool(
                    cluster_id=cluster.id,
                    name=up["name"],
                    protocol=proto,
                    balance_algo=up["balance"],
                    health_check_type="tcp" if proto == "tcp" else "http",
                )
                db.add(pool)
                db.flush()
                existing_pools[pool.name] = pool
                created_pools += 1

            cur_srvs = {
                (s.address, s.port)
                for s in db.query(BackendServer).filter(BackendServer.pool_id == pool.id).all()
            }
            for srv in up["servers"]:
                if (srv["address"], srv["port"]) not in cur_srvs:
                    db.add(
                        BackendServer(
                            pool_id=pool.id,
                            name=srv["name"],
                            address=srv["address"],
                            port=srv["port"],
                            weight=max(0, min(256, int(srv["weight"]))),
                            state=srv["state"],
                            is_backup=srv["is_backup"],
                        )
                    )
                    cur_srvs.add((srv["address"], srv["port"]))
                    created_servers += 1

        for site in parsed["servers"]:
            b_port = int(site["bind_port"])
            if (b_port, site["name"]) in existing_lr_keys or b_port in existing_lr_ports:
                continue
            target_pool = existing_pools.get(site.get("upstream", ""))
            lr = ListenerRoute(
                cluster_id=cluster.id,
                name=site["name"],
                protocol=site["protocol"],
                bind_address=site.get("bind_address", "0.0.0.0"),
                bind_port=b_port,
                domains=site.get("domains", ""),
                default_pool_id=target_pool.id if target_pool else None,
                websocket_enabled=bool(site.get("websocket_enabled", False)),
                enabled=True,
            )
            db.add(lr)
            existing_lr_keys.add((b_port, site["name"]))
            existing_lr_ports[b_port] = lr
            created_listeners += 1

    db.flush()
    return {
        "created_pools": created_pools,
        "created_servers": created_servers,
        "created_listeners": created_listeners,
    }


def _probe_nginx_backends_via_node(
    client: paramiko.SSHClient,
    db: Session,
    cluster: LBCluster,
    now: datetime,
    vts_upstreams: Optional[Dict] = None,
) -> None:
    """Actively probe backend server reachability & RTT from the active Nginx node + merge VTS stats."""
    all_servers: List[Tuple[UpstreamPool, BackendServer]] = []
    for pool in cluster.pools:
        for srv in pool.servers:
            all_servers.append((pool, srv))
    if not all_servers:
        return

    vts_map: Dict[Tuple[str, str], Dict] = {}
    if isinstance(vts_upstreams, dict):
        for zone_name, items in vts_upstreams.items():
            if not isinstance(items, list):
                continue
            for item in items:
                if isinstance(item, dict) and item.get("server"):
                    vts_map[(str(zone_name), str(item["server"]))] = item

    targets = [
        {"id": srv.id, "addr": srv.address, "port": int(srv.port)}
        for _, srv in all_servers
    ]
    probe_py = f"""python3 -c '
import concurrent.futures, json, socket, time
targets = {json.dumps(targets)}
def chk(t):
    t0 = time.monotonic()
    try:
        with socket.create_connection((t["addr"], t["port"]), timeout=1.2):
            ms = int(round((time.monotonic() - t0) * 1000))
            return str(t["id"]), {{"ok": True, "ms": max(1, ms), "reason": "TCP OK"}}
    except Exception as e:
        ms = int(round((time.monotonic() - t0) * 1000))
        return str(t["id"]), {{"ok": False, "ms": ms, "reason": type(e).__name__}}
with concurrent.futures.ThreadPoolExecutor(max_workers=min(16, max(1, len(targets)))) as ex:
    res = dict(ex.map(chk, targets))
print(json.dumps(res))
' 2>/dev/null || true"""
    _, raw_res, _ = _exec(client, probe_py, timeout=8)
    probe_map: Dict[str, Dict] = {}
    if raw_res.strip().startswith("{"):
        try:
            probe_map = json.loads(raw_res.strip().splitlines()[-1])
        except Exception:
            probe_map = {}

    for pool, srv in all_servers:
        ep = f"{srv.address}:{srv.port}"
        vts_info = (
            vts_map.get((pool.name, ep))
            or vts_map.get((f"up_{_safe_ident(pool.name)}", ep))
            or vts_map.get((f"stream_{_safe_ident(pool.name)}", ep))
        )
        p_info = probe_map.get(str(srv.id))

        if srv.state == "maint":
            srv.runtime_status = "MAINT"
        elif srv.state == "drain":
            srv.runtime_status = "DRAIN"
        elif vts_info and vts_info.get("down") is True:
            srv.runtime_status = "MAINT"
        elif p_info is not None:
            srv.runtime_status = "UP" if p_info.get("ok") else "DOWN"
            srv.check_duration_ms = int(p_info.get("ms", 0))
            srv.last_check_reason = str(p_info.get("reason", ""))[:60]
        elif vts_info is not None:
            srv.runtime_status = "UP"
            srv.check_duration_ms = int(vts_info.get("responseMsec", 0) or 0)
            srv.last_check_reason = "VTS OK"

        if vts_info and srv.check_duration_ms == 0 and vts_info.get("responseMsec"):
            srv.check_duration_ms = int(vts_info.get("responseMsec", 0))
        srv.updated_at = now


def probe_node(db: Session, node: LBNode, force_sync_routing: bool = False) -> Dict:
    """Inspect remote HAProxy/Nginx node, auto-detect binary/version/VIP/configs, and sample live telemetry."""
    cluster = db.get(LBCluster, node.cluster_id)
    if not cluster:
        return {"id": node.id, "status": "error", "error": "Cluster not found"}

    now = datetime.now(timezone.utc)
    try:
        client = _connect_node(db, node, timeout=6)
    except Exception as exc:
        node.status = "offline"
        node.service_active = False
        node.vip_holder = False
        node.last_error = str(exc)[:480]
        node.last_checked_at = now
        db.commit()
        reconcile_cluster_ha_state(db, cluster.id)
        return {"id": node.id, "name": node.name, "status": "offline", "error": str(exc)}

    try:
        engine = cluster.engine
        env_info = _discover_remote_engine_env(client, engine)

        # Auto-correct cluster engine if user created a brand-new 1-node empty cluster with the opposite engine selected
        if not env_info.get("BIN") and env_info.get("OTHER_ACTIVE") == "1":
            with _DISCOVERY_LOCK:
                db.refresh(cluster)
                node_cnt = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).count()
                lr_cnt = db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).count()
                pl_cnt = db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).count()
                if node_cnt <= 1 and lr_cnt == 0 and pl_cnt == 0:
                    flipped = "nginx" if engine == "haproxy" else "haproxy"
                    cluster.engine = flipped
                    engine = flipped
                    node.config_path = (
                        "/etc/haproxy/haproxy.cfg"
                        if flipped == "haproxy"
                        else "/etc/nginx/conf.d/openlb_routes.conf"
                    )
                    db.commit()
                    env_info = _discover_remote_engine_env(client, engine)

        bin_path = env_info.get("BIN", "")
        is_active = env_info.get("ACTIVE") == "1" and bool(bin_path)
        clean_ver = format_clean_engine_version(engine, env_info.get("VER", ""))
        engine_label = "HAProxy" if engine == "haproxy" else "Nginx"

        # Auto-detect Keepalived VIP & check current VIP ownership
        _, ip_out, _ = _exec(client, "ip -o -4 addr show 2>/dev/null || ip -o addr show 2>/dev/null", timeout=6)
        prev_holder = node.vip_holder
        vip_holder = _auto_detect_keepalived_and_vip(client, cluster, node, ip_out)
        if cluster.keepalived_enabled and cluster.vip_address and prev_holder and not vip_holder:
            dispatch_alert(
                db,
                "failover",
                f"VIP Failover Detected ({cluster.name})",
                f"Node {node.name} ({node.address}) lost VIP {cluster.vip_address}.",
            )

        # Fetch primary config & full expanded config (conf.d / stream) + auto-align socket/paths
        remote_cfg, full_cfg = _fetch_remote_lb_bundle(client, engine, node, env_info=env_info)
        remote_sha = sha256_text(remote_cfg) if remote_cfg else ""
        drift = bool(node.expected_sha256 and remote_sha and remote_sha != node.expected_sha256)
        if drift and not node.drift_detected:
            cfg_file = node.config_path or ""
            dispatch_alert(
                db,
                "drift",
                f"Config Drift Detected ({cluster.name})",
                f"Node {node.name} ({node.address}) file {cfg_file} modified outside OpenLB.",
            )

        # Persist auto-detected Keepalived VIP & admin_socket/snippets paths before discovery lock
        db.commit()

        # Auto-discover existing listeners & upstream pools on empty cluster (or when explicitly requested)
        sync_stats = {"created_pools": 0, "created_servers": 0, "created_listeners": 0}
        with _DISCOVERY_LOCK:
            db.refresh(cluster)
            has_existing = (
                db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).count() > 0
                or db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).count() > 0
            )
            if force_sync_routing or not has_existing:
                sync_stats = sync_discovered_routing(db, cluster, full_cfg)
                db.commit()
                db.refresh(cluster)

        # Collect live telemetry (HAProxy socket / Nginx stub_status + VTS + /proc/net/dev + ss)
        active_conns = 0
        req_rate = 0
        err_5xx = 0
        in_mbps = 0.0
        out_mbps = 0.0
        fe_stats: Dict[str, Dict] = {}

        _, net_out, _ = _exec(client, "cat /proc/net/dev 2>/dev/null || true", timeout=4)
        rx_bytes, tx_bytes = _parse_proc_net_dev(net_out)
        nic_in_mbps, nic_out_mbps, _ = _compute_delta_rates(
            f"nic:{node.id}", rx_bytes, tx_bytes, 0
        )

        _, ss_out, _ = _exec(client, "ss -Htan state established 2>/dev/null || true", timeout=4)
        port_conns_map = _parse_ss_port_conns(ss_out)

        is_passive_backup = (not vip_holder) and any(
            n.vip_holder and n.status == "online"
            for n in cluster.nodes
            if n.id != node.id
        )

        if engine == "haproxy":
            sock_path = node.admin_socket or "/run/haproxy/admin.sock"
            stat_cmd = _haproxy_socket_cmd(sock_path, "show stat")
            _, stat_csv, _ = _exec(client, stat_cmd, timeout=6)
            if stat_csv.strip():
                active_conns, req_rate, err_5xx, fe_stats, srv_stats = _parse_haproxy_stat_csv(
                    stat_csv
                )
                total_fe_in = sum(v["bin"] for v in fe_stats.values())
                total_fe_out = sum(v["bout"] for v in fe_stats.values())
                fe_in_m, fe_out_m, _ = _compute_delta_rates(
                    f"hap_total:{node.id}", total_fe_in, total_fe_out, 0
                )
                in_mbps = fe_in_m if (fe_in_m > 0 or total_fe_in > 0) else nic_in_mbps
                out_mbps = fe_out_m if (fe_out_m > 0 or total_fe_out > 0) else nic_out_mbps
                if not is_passive_backup:
                    for pool in cluster.pools:
                        be_key = f"be_{_safe_ident(pool.name)}"
                        for srv in pool.servers:
                            sv_key = _safe_ident(srv.name)
                            info = (
                                srv_stats.get((be_key, sv_key))
                                or srv_stats.get((pool.name, srv.name))
                                or srv_stats.get((pool.name, f"{srv.address}:{srv.port}"))
                                or srv_stats.get((pool.name, srv.address))
                            )
                            if info:
                                srv.runtime_status = info["status"]
                                srv.active_sessions = info["scur"]
                                srv.check_duration_ms = info["check_duration"]
                                srv.last_check_reason = info["check_status"]
                                srv.updated_at = now
            else:
                in_mbps = nic_in_mbps
                out_mbps = nic_out_mbps
                active_conns = sum(port_conns_map.values())
        else:
            status_url = node.stub_status_url or "http://127.0.0.1/nginx_status"
            _, stub_out, _ = _exec(client, f"curl -fsS --max-time 2 '{status_url}' 2>/dev/null || true", timeout=5)
            total_reqs = 0
            vts_upstreams = None
            if stub_out.strip():
                if stub_out.lstrip().startswith("{"):
                    try:
                        vts = json.loads(stub_out)
                        conns_obj = vts.get("connections", {})
                        active_conns = int(conns_obj.get("active", 0))
                        total_reqs = int(conns_obj.get("requests", 0))
                        server_zones = vts.get("serverZones", {})
                        vts_upstreams = vts.get("upstreamZones", {})
                        vts_in = sum(int(z.get("inBytes", 0)) for z in server_zones.values())
                        vts_out = sum(int(z.get("outBytes", 0)) for z in server_zones.values())
                        err_5xx = sum(int(z.get("responses", {}).get("5xx", 0)) for z in server_zones.values())
                        in_mbps, out_mbps, req_rate = _compute_delta_rates(
                            f"ngx_vts:{node.id}", vts_in, vts_out, total_reqs
                        )
                    except Exception:
                        in_mbps, out_mbps = nic_in_mbps, nic_out_mbps
                else:
                    active_conns, total_reqs = _parse_nginx_stub_status(stub_out)
                    _, _, req_rate = _compute_delta_rates(
                        f"ngx_stub:{node.id}", rx_bytes, tx_bytes, total_reqs
                    )
                    in_mbps, out_mbps = nic_in_mbps, nic_out_mbps
            else:
                in_mbps, out_mbps = nic_in_mbps, nic_out_mbps
                active_conns = sum(port_conns_map.values())

            if not is_passive_backup and is_active:
                _probe_nginx_backends_via_node(
                    client=client,
                    db=db,
                    cluster=cluster,
                    now=now,
                    vts_upstreams=vts_upstreams,
                )

        if not bin_path:
            other_label = "Nginx" if engine == "haproxy" else "HAProxy"
            node.engine_version = "未安装"
            node.last_error = (
                f"主机未安装 {engine_label}（检测到正在运行 {other_label}）"
                if env_info.get("OTHER_ACTIVE") == "1"
                else f"未在主机检测到 {engine_label} 可执行程序"
            )
        elif not is_active:
            node.engine_version = clean_ver or engine_label
            node.last_error = f"{engine_label} 服务未运行"
        else:
            node.engine_version = clean_ver or engine_label
            node.last_error = ""

        node.service_active = is_active
        node.vip_holder = vip_holder
        node.config_sha256 = remote_sha
        node.drift_detected = drift
        node.drift_remote_content = remote_cfg[:20000] if drift else ""
        node.active_conns = active_conns
        node.req_rate = req_rate
        node.err_5xx_count = err_5xx
        node.in_mbps = in_mbps
        node.out_mbps = out_mbps
        node.status = "online" if is_active else "degraded"
        node.last_checked_at = now
        _record_port_samples(
            db=db,
            cluster=cluster,
            node=node,
            now=now,
            fe_stats=fe_stats,
            node_in_mbps=in_mbps,
            node_out_mbps=out_mbps,
            node_qps=req_rate,
            node_conns=active_conns,
            node_err_5xx=err_5xx,
            port_conns_map=port_conns_map,
        )
        db.commit()
        reconcile_cluster_ha_state(db, cluster.id)
        db.refresh(node)

        return {
            "id": node.id,
            "name": node.name,
            "role": node.role,
            "status": node.status,
            "engine_version": node.engine_version,
            "service_active": node.service_active,
            "vip_holder": node.vip_holder,
            "vip_address": cluster.vip_address,
            "drift_detected": node.drift_detected,
            "active_conns": node.active_conns,
            "synced": sync_stats,
        }
    finally:
        client.close()


def runtime_set_server_state(
    db: Session,
    cluster: LBCluster,
    pool: UpstreamPool,
    server: BackendServer,
    target_state: Optional[str],
    target_weight: Optional[int],
    apply_live: bool = True,
) -> Dict:
    """Apply zero-downtime drain/maint/ready or weight change to HAProxy socket or Nginx modular/external upstream."""
    if target_state is not None:
        server.state = target_state
        server.runtime_status = (
            "MAINT" if target_state == "maint" else "DRAIN" if target_state == "drain" else "UP"
        )
    if target_weight is not None:
        server.weight = target_weight
    server.updated_at = datetime.now(timezone.utc)
    db.commit()

    node_logs: List[str] = []
    if not apply_live:
        return {"applied_live": False, "logs": ["Updated desired state in control plane database"]}

    nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
    if not nodes:
        return {"applied_live": False, "logs": ["No nodes registered in cluster; desired state saved"]}

    if cluster.engine == "haproxy":
        be_name = f"be_{_safe_ident(pool.name)}"
        sv_name = _safe_ident(server.name)
        ep_name = f"{server.address}:{server.port}"
        for node in nodes:
            try:
                client = _connect_node(db, node, timeout=5)
                try:
                    sock = node.admin_socket or "/run/haproxy/admin.sock"
                    _, found_sock, _ = _exec(
                        client,
                        f"for s in '{sock}' /var/lib/haproxy/haproxy.sock /run/haproxy/admin.sock /var/run/haproxy.sock; do "
                        f"[ -S \"$s\" ] && echo \"$s\" && break; done 2>/dev/null || true",
                        timeout=4,
                    )
                    if found_sock.strip():
                        sock = found_sock.strip().splitlines()[0].strip()
                    candidates = [
                        f"{be_name}/{sv_name}",
                        f"{pool.name}/{server.name}",
                        f"{pool.name}/{ep_name}",
                    ]
                    seen_c: Set[str] = set()
                    shell_parts: List[str] = []
                    for tgt in candidates:
                        if tgt in seen_c:
                            continue
                        seen_c.add(tgt)
                        if target_state is not None:
                            shell_parts.append(_haproxy_socket_cmd(sock, f"set server {tgt} state {target_state}"))
                        if target_weight is not None:
                            shell_parts.append(_haproxy_socket_cmd(sock, f"set server {tgt} weight {target_weight}"))
                    shell_cmd = " ; ".join(shell_parts)
                    code, out, err = _exec(client, shell_cmd, timeout=8)
                    node_logs.append(
                        f"[{node.name}] socket rc={code} out={out.strip()} err={err.strip()}"
                    )
                finally:
                    client.close()
            except Exception as exc:
                node_logs.append(f"[{node.name}] skipped ({exc})")
    else:
        pool_servers = (
            db.query(BackendServer)
            .filter(BackendServer.pool_id == pool.id)
            .order_by(BackendServer.id.asc())
            .all()
        )
        for node in nodes:
            try:
                client = _connect_node(db, node, timeout=6)
                try:
                    (
                        ngx_bin,
                        main_cfg,
                        up_dir,
                        stream_dir,
                        has_stream_dir,
                        ext_ports,
                        ext_ups,
                    ) = _discover_nginx_runtime_and_externals(
                        client,
                        node,
                        ensure_includes=True,
                        need_stream=(pool.protocol == "tcp"),
                    )
                    rolled_files: List[Tuple[str, str]] = []

                    if pool.name in ext_ups:
                        # Update server weights/down flags directly inside the imported external .conf file
                        list_cmd = (
                            f"for f in '{up_dir}'/*.conf '{stream_dir}'/*.conf '{main_cfg}'; do "
                            f"[ -f \"$f\" ] || continue; "
                            f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; "
                            f"grep -Eq '^[[:space:]]*upstream[[:space:]]+{re.escape(pool.name)}[[:space:]{{]' \"$f\" && echo \"$f\"; "
                            f"done 2>/dev/null || true"
                        )
                        _, matched_files, _ = _exec(client, list_cmd, timeout=5)
                        for mf in [x.strip() for x in matched_files.splitlines() if x.strip()]:
                            _, orig_txt, _ = _exec(client, f"cat '{mf}' 2>/dev/null || true", timeout=5)
                            new_txt, changed = rewrite_nginx_upstream_block(orig_txt, pool.name, pool_servers)
                            if changed:
                                bak_mf = f"{mf}.openlb.bak"
                                _exec(client, f"cp -f '{mf}' '{bak_mf}' 2>/dev/null || true")
                                _sftp_write_text(client, mf, new_txt)
                                rolled_files.append((bak_mf, mf))
                    else:
                        _, upstreams_conf = render_nginx_configs(
                            db, cluster, exclude_ports=ext_ports, exclude_upstreams=ext_ups
                        )
                        target_path = posixpath.join(up_dir, "openlb_upstreams.conf")
                        backup_path = f"{target_path}.openlb.bak"
                        _exec(client, f"cp -f '{target_path}' '{backup_path}' 2>/dev/null || true")
                        _sftp_write_text(client, target_path, upstreams_conf)
                        rolled_files.append((backup_path, target_path))
                        if has_stream_dir:
                            st_conf = render_nginx_stream_config(db, cluster, exclude_ports=ext_ports)
                            st_path = posixpath.join(stream_dir, "openlb_stream.conf")
                            st_bak = f"{st_path}.openlb.bak"
                            _exec(client, f"cp -f '{st_path}' '{st_bak}' 2>/dev/null || true")
                            _sftp_write_text(client, st_path, st_conf)
                            rolled_files.append((st_bak, st_path))

                    code, out, err = _exec(client, f"'{ngx_bin}' -t -c '{main_cfg}' 2>&1", timeout=8)
                    if code != 0:
                        for bak_f, cur_f in rolled_files:
                            _exec(client, f"if [ -f '{bak_f}' ]; then mv -f '{bak_f}' '{cur_f}'; fi 2>/dev/null || true")
                        node_logs.append(f"[{node.name}] nginx -t failed, rolled back: {out}{err}")
                    else:
                        rc2, o2, e2 = _exec(
                            client,
                            f"'{ngx_bin}' -s reload -c '{main_cfg}' 2>&1 || systemctl reload nginx 2>&1",
                            timeout=8,
                        )
                        node_logs.append(f"[{node.name}] upstream hot-reloaded rc={rc2} {o2}{e2}".strip())
                finally:
                    client.close()
            except Exception as exc:
                node_logs.append(f"[{node.name}] skipped ({exc})")

    return {"applied_live": True, "logs": node_logs}


def _discover_haproxy_extra_files(client: paramiko.SSHClient, main_path: str) -> Tuple[List[str], Set[int], Set[str]]:
    """Inspect remote haproxy systemd unit & live process cmdline for extra `-f` config files."""
    _, unit_txt, _ = _exec(
        client,
        "systemctl cat haproxy 2>/dev/null || true; "
        "for p in $(pgrep -x haproxy 2>/dev/null); do "
        "printf '\\nExecStart='; tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null; "
        "done 2>/dev/null || true",
        timeout=5,
    )
    extra_files: List[str] = []
    norm_main = posixpath.normpath(main_path)
    for ln in unit_txt.splitlines():
        s = ln.strip()
        if not s.startswith("ExecStart="):
            continue
        for m in re.finditer(r"-f\s+(\S+)", s):
            fp = m.group(1).strip("'\"")
            if fp.startswith("$"):
                continue
            fp_norm = posixpath.normpath(fp)
            if fp_norm != norm_main and fp_norm not in extra_files:
                extra_files.append(fp_norm)

    ext_ports: Set[int] = set()
    ext_names: Set[str] = set()
    for ef in extra_files:
        _, raw_ef, _ = _exec(client, f"cat '{ef}' 2>/dev/null || true", timeout=5)
        if not raw_ef.strip():
            continue
        parsed = parse_existing_haproxy_cfg(raw_ef)
        for fe in parsed["frontends"]:
            ext_ports.add(int(fe["bind_port"]))
            ext_names.add(fe["name"])
        for be in parsed["backends"]:
            ext_names.add(be["name"])
    return extra_files, ext_ports, ext_names


def _discover_nginx_runtime_and_externals(
    client: paramiko.SSHClient,
    node: LBNode,
    ensure_includes: bool = False,
    need_stream: bool = False,
) -> Tuple[str, str, str, str, bool, Set[int], Set[str]]:
    """Discover real nginx binary, main nginx.conf, http/stream include dirs, auto-wire includes, and scan external ports."""
    env = _discover_remote_engine_env(client, "nginx")
    ngx_bin = env.get("BIN") or "nginx"
    main_cfg = env.get("MAIN_CFG") or "/etc/nginx/nginx.conf"
    prefix_dir = env.get("PREFIX") or posixpath.dirname(posixpath.dirname(main_cfg))
    has_stream_mod = env.get("HAS_STREAM") == "1"

    _, main_raw, _ = _exec(client, f"cat '{main_cfg}' 2>/dev/null || true", timeout=5)
    http_inc_dir, stream_inc_dir, has_http_inc, has_stream_inc = detect_nginx_include_dirs(
        main_cfg, main_raw, prefix_dir
    )

    if not node.snippets_dir or (
        node.snippets_dir == "/etc/nginx/conf.d" and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.snippets_dir = http_inc_dir
    if not node.config_path or (
        node.config_path == "/etc/nginx/conf.d/openlb_routes.conf"
        and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.config_path = posixpath.join(http_inc_dir, "openlb_routes.conf")

    snippets_dir = node.snippets_dir or http_inc_dir

    if ensure_includes and main_raw.strip():
        _exec(client, f"mkdir -p '{snippets_dir}'", timeout=4)
        updated_main = main_raw
        changed_main = False

        if not has_http_inc:
            # Inject modular include right before closing brace of http {} block
            m_http = re.search(r"\bhttp\s*\{", updated_main)
            if m_http:
                b_open = updated_main.find("{", m_http.start())
                depth = 0
                b_close = -1
                for idx in range(b_open, len(updated_main)):
                    if updated_main[idx] == "{":
                        depth += 1
                    elif updated_main[idx] == "}":
                        depth -= 1
                        if depth == 0:
                            b_close = idx
                            break
                if b_close > 0:
                    updated_main = (
                        updated_main[:b_close].rstrip()
                        + f"\n    include {snippets_dir}/*.conf;\n"
                        + updated_main[b_close:]
                    )
                    changed_main = True

        if need_stream and has_stream_mod and not has_stream_inc:
            _exec(client, f"mkdir -p '{stream_inc_dir}'", timeout=4)
            updated_main = (
                updated_main.rstrip()
                + f"\n\nstream {{\n    include {stream_inc_dir}/*.conf;\n}}\n"
            )
            changed_main = True
            has_stream_inc = True

        if changed_main:
            main_bak = f"{main_cfg}.openlb.bak"
            _exec(client, f"cp -f '{main_cfg}' '{main_bak}' 2>/dev/null || true")
            _sftp_write_text(client, main_cfg, updated_main)
            rc_m, _, _ = _exec(client, f"'{ngx_bin}' -t -c '{main_cfg}' 2>&1", timeout=8)
            if rc_m != 0:
                _exec(client, f"mv -f '{main_bak}' '{main_cfg}' 2>/dev/null || true")
                has_stream_inc = False

    _, st_chk, _ = _exec(client, f"[ -d '{stream_inc_dir}' ] && echo YES || echo NO", timeout=4)
    has_stream_dir = (st_chk.strip() == "YES") and (has_stream_inc or has_stream_mod)

    # Gather ports/upstreams in non-OpenLB conf files so we never conflict on listen port
    scan_cmd = (
        f"for f in '{snippets_dir}'/*.conf '{stream_inc_dir}'/*.conf; do "
        f"[ -f \"$f\" ] || continue; "
        f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; "
        f"cat \"$f\"; printf '\\n'; done 2>/dev/null || true"
    )
    _, ext_raw, _ = _exec(client, scan_cmd, timeout=6)
    ext_ports: Set[int] = set()
    ext_ups: Set[str] = set()
    if ext_raw.strip():
        parsed = parse_existing_nginx_conf(ext_raw)
        for s in parsed["servers"]:
            ext_ports.add(int(s["bind_port"]))
        for u in parsed["upstreams"]:
            ext_ups.add(u["name"])
    return ngx_bin, main_cfg, snippets_dir, stream_inc_dir, has_stream_dir, ext_ports, ext_ups


def hot_apply_cluster_config(
    db: Session,
    cluster: LBCluster,
    triggered_by: str,
    reason: str = "",
) -> Dict:
    """Cloud-style automatic zero-downtime hot reload whenever routing rules change in UI."""
    nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
    if not nodes:
        return {
            "applied": False,
            "status": "no_nodes",
            "version": cluster.config_version,
            "message": "配置已保存，接入计算节点后将自动热加载生效",
            "log": "",
        }

    snap = publish_cluster_transaction(
        db=db,
        cluster=cluster,
        triggered_by=triggered_by,
        canary_backup_first=True,
        dry_run=False,
        override_config=None,
        sync_keepalived=False,
        comment=reason or "Auto hot-apply on control plane change",
    )
    if snap.status == "published":
        return {
            "applied": True,
            "status": "published",
            "version": snap.version,
            "message": f"配置已自动热加载生效（已同步 {len(nodes)} 台节点）",
            "log": snap.publish_log,
        }
    err_lines = [ln for ln in (snap.publish_log or "").splitlines() if "ERROR:" in ln]
    err_brief = err_lines[-1].replace("ERROR:", "").strip() if err_lines else "节点语法校验或连接失败"
    return {
        "applied": False,
        "status": snap.status,
        "version": snap.version,
        "message": f"配置已保存，但热加载失败（已自动回滚）：{err_brief[:160]}",
        "log": snap.publish_log,
    }


def publish_cluster_transaction(
    db: Session,
    cluster: LBCluster,
    triggered_by: str,
    canary_backup_first: bool = True,
    dry_run: bool = False,
    override_config: Optional[str] = None,
    sync_keepalived: bool = False,
    comment: str = "",
) -> ConfigSnapshot:
    """Non-destructive 4-stage atomic cluster hot-apply: merge host baseline -> pre-flight check -> backup-first canary -> auto-rollback."""
    last_snap = (
        db.query(ConfigSnapshot)
        .filter(ConfigSnapshot.cluster_id == cluster.id)
        .order_by(ConfigSnapshot.version.desc())
        .first()
    )
    prev_cfg = last_snap.rendered_config if last_snap else ""

    if cluster.engine == "haproxy":
        rendered_main = override_config if override_config is not None else render_haproxy_config(db, cluster)
        rendered_upstreams = ""
    else:
        gen_routes, gen_upstreams = render_nginx_configs(db, cluster)
        rendered_main = override_config if override_config is not None else gen_routes
        rendered_upstreams = gen_upstreams

    vrrp_pass = crypto_service.decrypt(cluster.vrrp_auth_pass_enc) or "openlb88"
    ka_master = render_keepalived_config(cluster, "master", 110, vrrp_pass) if cluster.keepalived_enabled else ""
    ka_backup = render_keepalived_config(cluster, "backup", 90, vrrp_pass) if cluster.keepalived_enabled else ""

    diff_txt = build_unified_diff(prev_cfg, rendered_main, label=f"{cluster.name}.{cluster.engine}")
    logs: List[str] = []
    if comment:
        logs.append(f"Comment: {comment}")

    nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
    if canary_backup_first:
        role_order = {"backup": 0, "standalone": 1, "master": 2}
        nodes.sort(key=lambda n: (role_order.get(n.role, 1), n.id))

    if dry_run or not nodes:
        if not nodes:
            logs.append("No remote nodes bound to cluster; snapshot saved in staged mode.")
        else:
            logs.append("Dry-run pre-flight mode enabled; remote configs left unchanged.")
            for node in nodes:
                try:
                    client = _connect_node(db, node, timeout=6)
                    try:
                        if cluster.engine == "haproxy":
                            hap_env = _discover_remote_engine_env(client, "haproxy")
                            hap_bin = hap_env.get("BIN") or "haproxy"
                            main_path = hap_env.get("MAIN_CFG") or node.config_path or "/etc/haproxy/haproxy.cfg"
                            extra_files, ext_ports, ext_names = _discover_haproxy_extra_files(client, main_path)
                            _, remote_cur, _ = _exec(client, f"cat '{main_path}' 2>/dev/null || true", timeout=6)
                            if override_config is not None:
                                node_cfg = override_config
                            else:
                                managed_blk = render_haproxy_managed_sections(
                                    db, cluster, exclude_ports=ext_ports, exclude_names=ext_names
                                )
                                node_cfg = merge_haproxy_managed_block(remote_cur, managed_blk, rendered_main)
                            tmp_path = f"/tmp/openlb_check_{uuid.uuid4().hex[:8]}.cfg"
                            _sftp_write_text(client, tmp_path, node_cfg)
                            extra_flags = " ".join(f"-f '{ef}'" for ef in extra_files)
                            rc, out, err = _exec(client, f"'{hap_bin}' -c -f '{tmp_path}' {extra_flags} 2>&1", timeout=10)
                            _exec(client, f"rm -f '{tmp_path}'")
                            logs.append(f"[{node.name}] dry-run check rc={rc}: {(out + err).strip()}")
                        else:
                            ngx_bin, main_cfg, _, _, _, _, _ = _discover_nginx_runtime_and_externals(client, node)
                            rc, out, err = _exec(client, f"'{ngx_bin}' -t -c '{main_cfg}' 2>&1", timeout=10)
                            logs.append(f"[{node.name}] dry-run check rc={rc}: {(out + err).strip()}")
                    finally:
                        client.close()
                except Exception as exc:
                    logs.append(f"[{node.name}] dry-run skipped (unreachable: {exc})")

        next_ver = cluster.config_version + 1
        cluster.config_version = next_ver
        snap = ConfigSnapshot(
            cluster_id=cluster.id,
            version=next_ver,
            engine=cluster.engine,
            rendered_config=rendered_main,
            rendered_upstreams=rendered_upstreams,
            keepalived_master_cfg=ka_master,
            keepalived_backup_cfg=ka_backup,
            diff_summary=diff_txt,
            status="staged" if dry_run or not nodes else "published",
            canary_mode=canary_backup_first,
            publish_log="\n".join(logs),
            triggered_by=triggered_by,
        )
        db.add(snap)
        db.commit()
        db.refresh(snap)
        return snap

    # Real transactional hot-apply with non-destructive host merge & auto-rollback
    updated_nodes: List[Tuple[LBNode, str, str, str]] = []  # (node, bak_file, main_file, reload_cmd)
    failed_reason = ""
    last_deployed_main = rendered_main

    for node in nodes:
        logs.append(f"--- Hot-applying to {node.name} ({node.address}, role={node.role}) ---")
        try:
            client = _connect_node(db, node, timeout=8)
        except Exception as exc:
            failed_reason = f"SSH connection to {node.name} failed: {exc}"
            logs.append(f"ERROR: {failed_reason}")
            break

        try:
            if cluster.engine == "haproxy":
                hap_env = _discover_remote_engine_env(client, "haproxy")
                hap_bin = hap_env.get("BIN") or "haproxy"
                main_path = hap_env.get("MAIN_CFG") or node.config_path or "/etc/haproxy/haproxy.cfg"
                node.config_path = main_path
                extra_files, ext_ports, ext_names = _discover_haproxy_extra_files(client, main_path)
                _, remote_cur, _ = _exec(client, f"cat '{main_path}' 2>/dev/null || true", timeout=6)
                if override_config is not None:
                    node_cfg = override_config
                else:
                    managed_blk = render_haproxy_managed_sections(
                        db, cluster, exclude_ports=ext_ports, exclude_names=ext_names
                    )
                    node_cfg = merge_haproxy_managed_block(remote_cur, managed_blk, rendered_main)

                last_deployed_main = node_cfg
                tmp_path = f"/tmp/openlb_haproxy_{uuid.uuid4().hex[:8]}.cfg"
                bak_path = f"{main_path}.openlb.bak"
                _sftp_write_text(client, tmp_path, node_cfg)
                extra_flags = " ".join(f"-f '{ef}'" for ef in extra_files)
                rc_chk, out_chk, err_chk = _exec(
                    client, f"'{hap_bin}' -c -f '{tmp_path}' {extra_flags} 2>&1", timeout=10
                )
                if rc_chk != 0:
                    _exec(client, f"rm -f '{tmp_path}'")
                    failed_reason = f"HAProxy syntax check failed on {node.name}: {(out_chk + err_chk).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break

                _exec(client, f"cp -f '{main_path}' '{bak_path}' 2>/dev/null || true")
                _exec(client, f"mv -f '{tmp_path}' '{main_path}'")
                rc_rel, out_rel, err_rel = _exec(
                    client,
                    "systemctl reload haproxy 2>&1 || kill -USR2 $(pgrep -xo haproxy) 2>&1 || systemctl restart haproxy 2>&1",
                    timeout=12,
                )
                if rc_rel != 0:
                    _exec(client, f"mv -f '{bak_path}' '{main_path}' && (systemctl reload haproxy 2>&1 || true)")
                    failed_reason = f"HAProxy reload failed on {node.name}: {(out_rel + err_rel).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break
                updated_nodes.append((node, bak_path, main_path, "systemctl reload haproxy 2>&1 || true"))
                new_sha = sha256_text(node_cfg)
                logs.append(f"[{node.name}] HAProxy syntax validated and hot-reloaded cleanly.")
            else:
                need_stream = any(
                    lr.enabled and lr.protocol == "tcp" for lr in cluster.listeners
                )
                (
                    ngx_bin,
                    ngx_main_cfg,
                    snippets_dir,
                    stream_dir,
                    has_stream_dir,
                    ext_ports,
                    ext_ups,
                ) = _discover_nginx_runtime_and_externals(
                    client, node, ensure_includes=True, need_stream=need_stream
                )
                node_routes, node_upstreams = (
                    (override_config, rendered_upstreams)
                    if override_config is not None
                    else render_nginx_configs(db, cluster, exclude_ports=ext_ports, exclude_upstreams=ext_ups)
                )
                node_stream = (
                    render_nginx_stream_config(db, cluster, exclude_ports=ext_ports)
                    if has_stream_dir
                    else ""
                )
                main_path = posixpath.join(snippets_dir, "openlb_routes.conf")
                up_path = posixpath.join(snippets_dir, "openlb_upstreams.conf")
                st_path = posixpath.join(stream_dir, "openlb_stream.conf")
                bak_path = f"{main_path}.openlb.bak"
                bak_up = f"{up_path}.openlb.bak"
                bak_st = f"{st_path}.openlb.bak"

                _exec(client, f"cp -f '{main_path}' '{bak_path}' 2>/dev/null || true")
                _exec(client, f"cp -f '{up_path}' '{bak_up}' 2>/dev/null || true")
                if has_stream_dir:
                    _exec(client, f"cp -f '{st_path}' '{bak_st}' 2>/dev/null || true")

                _sftp_write_text(client, up_path, node_upstreams)
                _sftp_write_text(client, main_path, node_routes)
                if has_stream_dir:
                    _sftp_write_text(client, st_path, node_stream)

                rc_chk, out_chk, err_chk = _exec(
                    client, f"'{ngx_bin}' -t -c '{ngx_main_cfg}' 2>&1", timeout=10
                )
                if rc_chk != 0:
                    rb_cmd = (
                        f"if [ -f '{bak_path}' ]; then mv -f '{bak_path}' '{main_path}'; else rm -f '{main_path}'; fi; "
                        f"if [ -f '{bak_up}' ]; then mv -f '{bak_up}' '{up_path}'; else rm -f '{up_path}'; fi"
                    )
                    if has_stream_dir:
                        rb_cmd += f"; if [ -f '{bak_st}' ]; then mv -f '{bak_st}' '{st_path}'; else rm -f '{st_path}'; fi"
                    _exec(client, rb_cmd, timeout=8)
                    failed_reason = f"Nginx syntax check failed on {node.name}: {(out_chk + err_chk).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break

                rc_rel, out_rel, err_rel = _exec(
                    client,
                    f"'{ngx_bin}' -s reload -c '{ngx_main_cfg}' 2>&1 || systemctl reload nginx 2>&1",
                    timeout=10,
                )
                if rc_rel != 0:
                    _exec(
                        client,
                        f"mv -f '{bak_path}' '{main_path}' 2>/dev/null || true; "
                        f"mv -f '{bak_up}' '{up_path}' 2>/dev/null || true; "
                        f"'{ngx_bin}' -s reload -c '{ngx_main_cfg}' 2>&1 || true",
                    )
                    failed_reason = f"Nginx reload failed on {node.name}: {(out_rel + err_rel).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break
                updated_nodes.append(
                    (node, bak_path, main_path, f"'{ngx_bin}' -s reload -c '{ngx_main_cfg}' 2>&1 || true")
                )
                last_deployed_main = node_routes
                new_sha = sha256_text(node_routes)
                logs.append(f"[{node.name}] Nginx modular configs validated and hot-reloaded cleanly.")

            if sync_keepalived and cluster.keepalived_enabled:
                ka_cfg = render_keepalived_config(cluster, node.role, node.vrrp_priority, vrrp_pass)
                _sftp_write_text(client, "/etc/keepalived/keepalived.conf", ka_cfg)
                rc_ka, out_ka, err_ka = _exec(client, "systemctl reload keepalived 2>&1 || systemctl restart keepalived 2>&1", timeout=10)
                logs.append(f"[{node.name}] Keepalived synced rc={rc_ka} {(out_ka + err_ka).strip()}")

            node.expected_sha256 = new_sha
            node.config_sha256 = new_sha
            node.drift_detected = False
            node.drift_remote_content = ""
        finally:
            client.close()

    # Auto-rollback any already updated nodes if a later node failed
    if failed_reason and updated_nodes:
        logs.append("=== Triggering automatic rollback on previously updated nodes ===")
        for prev_node, bak_file, orig_file, rel_cmd in updated_nodes:
            try:
                rb_client = _connect_node(db, prev_node, timeout=6)
                try:
                    _exec(rb_client, f"mv -f '{bak_file}' '{orig_file}' 2>/dev/null || true; {rel_cmd}", timeout=10)
                    logs.append(f"[{prev_node.name}] Rolled back to previous backup cleanly.")
                finally:
                    rb_client.close()
            except Exception as exc:
                logs.append(f"[{prev_node.name}] Rollback warning: {exc}")

    next_ver = cluster.config_version + 1
    if not failed_reason:
        cluster.config_version = next_ver
    else:
        dispatch_alert(
            db,
            "publish_fail",
            f"LB Hot-Apply Failed ({cluster.name})",
            failed_reason,
        )

    snap = ConfigSnapshot(
        cluster_id=cluster.id,
        version=next_ver,
        engine=cluster.engine,
        rendered_config=last_deployed_main,
        rendered_upstreams=rendered_upstreams,
        keepalived_master_cfg=ka_master,
        keepalived_backup_cfg=ka_backup,
        diff_summary=diff_txt,
        status="failed" if failed_reason else "published",
        canary_mode=canary_backup_first,
        publish_log="\n".join(logs),
        triggered_by=triggered_by,
    )
    db.add(snap)
    db.commit()
    db.refresh(snap)
    return snap


def sync_certificate_to_cluster(db: Session, cert: SSLCertificate, cluster: LBCluster) -> Dict:
    """Convert and push SSL certificate to all nodes in cluster using engine-native PEM layout."""
    cert_pem = crypto_service.decrypt(cert.cert_pem_enc) or ""
    key_pem = crypto_service.decrypt(cert.key_pem_enc) or ""
    chain_pem = crypto_service.decrypt(cert.chain_pem_enc) or ""
    artifacts = build_engine_cert_files(cert_pem, key_pem, chain_pem)
    slug = _safe_ident(cert.name)

    nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
    results = []
    for node in nodes:
        try:
            client = _connect_node(db, node, timeout=8)
            try:
                if cluster.engine == "haproxy":
                    dest = f"/etc/haproxy/certs/{slug}.pem"
                    _sftp_write_text(client, dest, artifacts["haproxy_combined"], mode=0o600)
                    rc, out, err = _exec(
                        client,
                        "systemctl reload haproxy 2>&1 || kill -USR2 $(pgrep -xo haproxy) 2>&1 || true",
                        timeout=10,
                    )
                    results.append({"node": node.name, "ok": rc == 0, "dest": dest, "detail": (out + err).strip()})
                else:
                    ngx_env = _discover_remote_engine_env(client, "nginx")
                    ngx_bin = ngx_env.get("BIN") or "nginx"
                    ngx_cfg = ngx_env.get("MAIN_CFG") or "/etc/nginx/nginx.conf"
                    fc_dest = f"/etc/nginx/certs/{slug}.fullchain.pem"
                    pk_dest = f"/etc/nginx/certs/{slug}.privkey.pem"
                    _sftp_write_text(client, fc_dest, artifacts["nginx_fullchain"], mode=0o644)
                    _sftp_write_text(client, pk_dest, artifacts["nginx_privkey"], mode=0o600)
                    rc, out, err = _exec(
                        client,
                        f"'{ngx_bin}' -t -c '{ngx_cfg}' 2>&1 && ('{ngx_bin}' -s reload -c '{ngx_cfg}' 2>&1 || systemctl reload nginx 2>&1 || true)",
                        timeout=10,
                    )
                    results.append({"node": node.name, "ok": rc == 0, "dest": fc_dest, "detail": (out + err).strip()})
            finally:
                client.close()
        except Exception as exc:
            results.append({"node": node.name, "ok": False, "dest": "", "detail": str(exc)})
    return {"cluster": cluster.name, "engine": cluster.engine, "results": results}


def tail_node_logs(
    db: Session,
    node: LBNode,
    log_type: str = "access",
    status_filter: str = "",
    lines: int = 80,
) -> Dict:
    """Auto-discover remote HAProxy/Nginx log files (standard, /usr/local/nginx, or journalctl) and tail lines."""
    cluster = db.get(LBCluster, node.cluster_id)
    if not cluster:
        return {"ok": False, "content": "Cluster not found"}

    safe_lines = max(10, min(500, lines))
    has_filter = bool(status_filter and re.match(r"^[0-9A-Za-z_|:.-]+$", status_filter))
    grep_pipe = f" | grep -E '{status_filter}' | tail -n {safe_lines}" if has_filter else ""
    read_lines = safe_lines * 3 if has_filter else safe_lines

    try:
        client = _connect_node(db, node, timeout=6)
        try:
            if cluster.engine == "haproxy":
                cmd = (
                    f"FOUND=''; "
                    f"for f in /var/log/haproxy.log /var/log/haproxy/haproxy.log /var/log/messages /var/log/syslog; do "
                    f"  if [ -s \"$f\" ]; then FOUND=\"$FOUND $f\"; fi; "
                    f"done; "
                    f"if [ -n \"$FOUND\" ]; then tail -n {read_lines} $FOUND 2>/dev/null{grep_pipe}; "
                    f"else journalctl -u haproxy -n {read_lines} --no-pager 2>/dev/null{grep_pipe}; fi"
                )
            else:
                ngx_env = _discover_remote_engine_env(client, "nginx")
                prefix = ngx_env.get("PREFIX") or "/usr/local/nginx"
                fname = "error.log" if log_type == "error" else "access.log"
                cmd = (
                    f"FOUND=''; "
                    f"for f in '{prefix}/logs/{fname}' '/usr/local/nginx/logs/{fname}' '/var/log/nginx/{fname}' "
                    f"'/usr/local/openresty/nginx/logs/{fname}' '/data/logs/nginx/{fname}'; do "
                    f"  if [ -f \"$f\" ] && ! printf '%s ' \"$FOUND\" | grep -Fq \"$f \"; then FOUND=\"$FOUND $f\"; fi; "
                    f"done; "
                    f"if [ -n \"$FOUND\" ]; then tail -n {read_lines} $FOUND 2>/dev/null{grep_pipe}; "
                    f"else journalctl -u nginx -u openresty -n {read_lines} --no-pager 2>/dev/null{grep_pipe}; fi"
                )
            _, out, err = _exec(client, cmd, timeout=10)
            return {"ok": True, "content": (out or err).strip() or "(当前暂无匹配的日志记录)"}
        finally:
            client.close()
    except Exception as exc:
        return {"ok": False, "content": f"SSH 拉取日志失败: {exc}"}
