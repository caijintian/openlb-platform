"""Agentless SSH/SFTP engine driver: probe, drift detection, Runtime Socket drain, atomic canary publish, rollback, cert sync, and log tailing."""

from datetime import datetime, timezone
import io
import logging
import posixpath
import re
from typing import Dict, List, Optional, Tuple
import uuid

import paramiko
from sqlalchemy.orm import Session

from ..models import (
    BackendServer,
    ConfigSnapshot,
    Credential,
    LBCluster,
    LBNode,
    SSLCertificate,
    UpstreamPool,
)
from .cert_service import build_engine_cert_files
from .crypto_service import crypto_service
from .notify_service import dispatch_alert
from .renderer_service import (
    _safe_ident,
    build_unified_diff,
    render_haproxy_config,
    render_keepalived_config,
    render_nginx_configs,
    sha256_text,
)

logging.getLogger("paramiko").setLevel(logging.CRITICAL)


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


def _parse_haproxy_stat_csv(csv_text: str) -> Tuple[int, int, int, Dict[Tuple[str, str], Dict]]:
    """Parse HAProxy `show stat` CSV output into aggregate metrics and per-server runtime state."""
    active_conns = 0
    req_rate = 0
    err_5xx = 0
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
            active_conns += int(row.get("scur") or 0)
            req_rate += int(row.get("req_rate") or 0)
            err_5xx += int(row.get("hrsp_5xx") or 0)
        elif svname not in ("BACKEND", "FRONTEND", ""):
            srv_stats[(pxname, svname)] = {
                "status": row.get("status", "UNKNOWN"),
                "scur": int(row.get("scur") or 0),
                "check_duration": int(row.get("check_duration") or 0),
                "check_status": row.get("check_status", ""),
                "weight": int(row.get("weight") or 0),
            }
    return active_conns, req_rate, err_5xx, srv_stats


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


def probe_node(db: Session, node: LBNode) -> Dict:
    """Inspect remote HAProxy/Nginx node version, service status, VIP holder, config drift, and live telemetry."""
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
        return {"id": node.id, "name": node.name, "status": "offline", "error": str(exc)}

    try:
        engine = cluster.engine
        svc = "haproxy" if engine == "haproxy" else "nginx"
        ver_cmd = "haproxy -v 2>&1 | head -n 1" if engine == "haproxy" else "nginx -v 2>&1 | head -n 1"
        _, ver_out, _ = _exec(client, ver_cmd, timeout=6)
        _, act_out, _ = _exec(client, f"systemctl is-active {svc} 2>/dev/null || pgrep -x {svc} >/dev/null && echo active || echo inactive", timeout=6)
        is_active = "active" in act_out.strip().splitlines()[-1:] if act_out.strip() else False

        # Check Keepalived VIP presence
        vip_holder = False
        if cluster.keepalived_enabled and cluster.vip_address:
            _, ip_out, _ = _exec(client, "ip -o addr show 2>/dev/null", timeout=6)
            prev_holder = node.vip_holder
            vip_holder = cluster.vip_address in ip_out
            if prev_holder and not vip_holder:
                dispatch_alert(
                    db,
                    "failover",
                    f"VIP Failover Detected ({cluster.name})",
                    f"Node {node.name} ({node.address}) lost VIP {cluster.vip_address}.",
                )

        # Read remote config for SHA256 & drift check
        cfg_file = node.config_path or ("/etc/haproxy/haproxy.cfg" if engine == "haproxy" else "/etc/nginx/conf.d/openlb_routes.conf")
        _, remote_cfg, _ = _exec(client, f"cat '{cfg_file}' 2>/dev/null || true", timeout=8)
        remote_sha = sha256_text(remote_cfg) if remote_cfg else ""
        drift = bool(node.expected_sha256 and remote_sha and remote_sha != node.expected_sha256)
        if drift and not node.drift_detected:
            dispatch_alert(
                db,
                "drift",
                f"Config Drift Detected ({cluster.name})",
                f"Node {node.name} ({node.address}) file {cfg_file} modified outside OpenLB.",
            )

        # Collect live telemetry
        active_conns = 0
        req_rate = 0
        err_5xx = 0
        if engine == "haproxy":
            sock_path = node.admin_socket or "/run/haproxy/admin.sock"
            stat_cmd = f"echo 'show stat' | socat stdio '{sock_path}' 2>/dev/null || true"
            _, stat_csv, _ = _exec(client, stat_cmd, timeout=6)
            if stat_csv.strip():
                active_conns, req_rate, err_5xx, srv_stats = _parse_haproxy_stat_csv(stat_csv)
                for pool in cluster.pools:
                    be_key = f"be_{_safe_ident(pool.name)}"
                    for srv in pool.servers:
                        sv_key = _safe_ident(srv.name)
                        info = srv_stats.get((be_key, sv_key)) or srv_stats.get((pool.name, srv.name))
                        if info:
                            srv.runtime_status = info["status"]
                            srv.active_sessions = info["scur"]
                            srv.check_duration_ms = info["check_duration"]
                            srv.last_check_reason = info["check_status"]
                            srv.updated_at = now
        else:
            status_url = node.stub_status_url or "http://127.0.0.1/nginx_status"
            _, stub_out, _ = _exec(client, f"curl -fsS --max-time 2 '{status_url}' 2>/dev/null || true", timeout=5)
            if stub_out.strip():
                active_conns, req_rate = _parse_nginx_stub_status(stub_out)

        node.engine_version = ver_out.strip()[:120]
        node.service_active = is_active
        node.vip_holder = vip_holder
        node.config_sha256 = remote_sha
        node.drift_detected = drift
        node.drift_remote_content = remote_cfg[:20000] if drift else ""
        node.active_conns = active_conns
        node.req_rate = req_rate
        node.err_5xx_count = err_5xx
        node.status = "online" if is_active else "degraded"
        node.last_error = ""
        node.last_checked_at = now
        db.commit()

        return {
            "id": node.id,
            "name": node.name,
            "status": node.status,
            "engine_version": node.engine_version,
            "service_active": node.service_active,
            "vip_holder": node.vip_holder,
            "drift_detected": node.drift_detected,
            "active_conns": node.active_conns,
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
    """Apply zero-downtime drain/maint/ready or weight change to HAProxy socket or Nginx modular upstream."""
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
        for node in nodes:
            try:
                client = _connect_node(db, node, timeout=5)
                try:
                    sock = node.admin_socket or "/run/haproxy/admin.sock"
                    cmds = []
                    if target_state is not None:
                        cmds.append(f"set server {be_name}/{sv_name} state {target_state}")
                    if target_weight is not None:
                        cmds.append(f"set server {be_name}/{sv_name} weight {target_weight}")
                    shell_cmd = " ; ".join(
                        f"echo '{c}' | socat stdio '{sock}'" for c in cmds
                    )
                    code, out, err = _exec(client, shell_cmd, timeout=8)
                    node_logs.append(
                        f"[{node.name}] socket rc={code} out={out.strip()} err={err.strip()}"
                    )
                finally:
                    client.close()
            except Exception as exc:
                node_logs.append(f"[{node.name}] skipped ({exc})")
    else:
        # Modular Nginx upstream snippet update + nginx -t + nginx -s reload
        _, upstreams_conf = render_nginx_configs(db, cluster)
        for node in nodes:
            try:
                client = _connect_node(db, node, timeout=6)
                try:
                    up_dir = node.snippets_dir or "/etc/nginx/conf.d"
                    target_path = posixpath.join(up_dir, "openlb_upstreams.conf")
                    backup_path = f"{target_path}.openlb.bak"
                    _exec(client, f"cp -f '{target_path}' '{backup_path}' 2>/dev/null || true")
                    _sftp_write_text(client, target_path, upstreams_conf)
                    code, out, err = _exec(client, "nginx -t 2>&1", timeout=8)
                    if code != 0:
                        _exec(client, f"mv -f '{backup_path}' '{target_path}' 2>/dev/null || true")
                        node_logs.append(f"[{node.name}] nginx -t failed, rolled back: {out}{err}")
                    else:
                        rc2, o2, e2 = _exec(client, "nginx -s reload 2>&1 || systemctl reload nginx 2>&1", timeout=8)
                        node_logs.append(f"[{node.name}] upstream hot-reloaded rc={rc2} {o2}{e2}".strip())
                finally:
                    client.close()
            except Exception as exc:
                node_logs.append(f"[{node.name}] skipped ({exc})")

    return {"applied_live": True, "logs": node_logs}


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
    """4-stage atomic cluster publish: render & diff -> pre-flight syntax check -> backup-first canary -> auto-rollback on failure."""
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
        # Push backup/standalone nodes before master to avoid wiping active traffic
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
                        tmp_path = f"/tmp/openlb_check_{uuid.uuid4().hex[:8]}.conf"
                        _sftp_write_text(client, tmp_path, rendered_main)
                        check_cmd = (
                            f"haproxy -c -f '{tmp_path}' 2>&1"
                            if cluster.engine == "haproxy"
                            else "nginx -t 2>&1"
                        )
                        rc, out, err = _exec(client, check_cmd, timeout=10)
                        _exec(client, f"rm -f '{tmp_path}'")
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

    # Real transactional rollout with rollback tracking
    updated_nodes: List[Tuple[LBNode, str, str]] = []  # (node, backup_file, main_file)
    failed_reason = ""
    new_sha = sha256_text(rendered_main)

    for node in nodes:
        logs.append(f"--- Deploying to {node.name} ({node.address}, role={node.role}) ---")
        try:
            client = _connect_node(db, node, timeout=8)
        except Exception as exc:
            failed_reason = f"SSH connection to {node.name} failed: {exc}"
            logs.append(f"ERROR: {failed_reason}")
            break

        try:
            if cluster.engine == "haproxy":
                main_path = node.config_path or "/etc/haproxy/haproxy.cfg"
                tmp_path = f"/tmp/openlb_haproxy_{uuid.uuid4().hex[:8]}.cfg"
                bak_path = f"{main_path}.openlb.bak"
                _sftp_write_text(client, tmp_path, rendered_main)
                rc_chk, out_chk, err_chk = _exec(client, f"haproxy -c -f '{tmp_path}' 2>&1", timeout=10)
                if rc_chk != 0:
                    _exec(client, f"rm -f '{tmp_path}'")
                    failed_reason = f"HAProxy syntax check failed on {node.name}: {(out_chk + err_chk).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break

                _exec(client, f"cp -f '{main_path}' '{bak_path}' 2>/dev/null || true")
                _exec(client, f"mv -f '{tmp_path}' '{main_path}'")
                rc_rel, out_rel, err_rel = _exec(client, "systemctl reload haproxy 2>&1 || systemctl restart haproxy 2>&1", timeout=12)
                if rc_rel != 0:
                    _exec(client, f"mv -f '{bak_path}' '{main_path}' && systemctl reload haproxy 2>&1 || true")
                    failed_reason = f"HAProxy reload failed on {node.name}: {(out_rel + err_rel).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break
                updated_nodes.append((node, bak_path, main_path))
                logs.append(f"[{node.name}] HAProxy syntax validated and reloaded cleanly.")
            else:
                snippets_dir = node.snippets_dir or "/etc/nginx/conf.d"
                main_path = posixpath.join(snippets_dir, "openlb_routes.conf")
                up_path = posixpath.join(snippets_dir, "openlb_upstreams.conf")
                bak_path = f"{main_path}.openlb.bak"
                bak_up = f"{up_path}.openlb.bak"

                _exec(client, f"cp -f '{main_path}' '{bak_path}' 2>/dev/null || true")
                _exec(client, f"cp -f '{up_path}' '{bak_up}' 2>/dev/null || true")
                _sftp_write_text(client, up_path, rendered_upstreams)
                _sftp_write_text(client, main_path, rendered_main)
                rc_chk, out_chk, err_chk = _exec(client, "nginx -t 2>&1", timeout=10)
                if rc_chk != 0:
                    _exec(client, f"mv -f '{bak_path}' '{main_path}' 2>/dev/null || true; mv -f '{bak_up}' '{up_path}' 2>/dev/null || true")
                    failed_reason = f"Nginx syntax check failed on {node.name}: {(out_chk + err_chk).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break
                rc_rel, out_rel, err_rel = _exec(client, "nginx -s reload 2>&1 || systemctl reload nginx 2>&1", timeout=10)
                if rc_rel != 0:
                    _exec(client, f"mv -f '{bak_path}' '{main_path}' 2>/dev/null || true; mv -f '{bak_up}' '{up_path}' 2>/dev/null || true; nginx -s reload 2>&1 || true")
                    failed_reason = f"Nginx reload failed on {node.name}: {(out_rel + err_rel).strip()}"
                    logs.append(f"ERROR: {failed_reason}")
                    break
                updated_nodes.append((node, bak_path, main_path))
                logs.append(f"[{node.name}] Nginx modular configs validated and reloaded cleanly.")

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
        for prev_node, bak_file, orig_file in updated_nodes:
            try:
                rb_client = _connect_node(db, prev_node, timeout=6)
                try:
                    svc = "haproxy" if cluster.engine == "haproxy" else "nginx"
                    _exec(rb_client, f"mv -f '{bak_file}' '{orig_file}' 2>/dev/null || true; systemctl reload {svc} 2>&1 || true", timeout=10)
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
            f"LB Publish Failed ({cluster.name})",
            failed_reason,
        )

    snap = ConfigSnapshot(
        cluster_id=cluster.id,
        version=next_ver,
        engine=cluster.engine,
        rendered_config=rendered_main,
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
                    rc, out, err = _exec(client, "systemctl reload haproxy 2>&1 || true", timeout=10)
                    results.append({"node": node.name, "ok": rc == 0, "dest": dest, "detail": (out + err).strip()})
                else:
                    fc_dest = f"/etc/nginx/certs/{slug}.fullchain.pem"
                    pk_dest = f"/etc/nginx/certs/{slug}.privkey.pem"
                    _sftp_write_text(client, fc_dest, artifacts["nginx_fullchain"], mode=0o644)
                    _sftp_write_text(client, pk_dest, artifacts["nginx_privkey"], mode=0o600)
                    rc, out, err = _exec(client, "nginx -t 2>&1 && nginx -s reload 2>&1", timeout=10)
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
    """Fetch recent access/error logs remotely with optional HTTP status code filter (e.g. 502|504)."""
    cluster = db.get(LBCluster, node.cluster_id)
    if not cluster:
        return {"ok": False, "content": "Cluster not found"}

    if cluster.engine == "haproxy":
        log_candidates = "/var/log/haproxy.log /var/log/syslog"
    elif log_type == "error":
        log_candidates = "/var/log/nginx/error.log"
    else:
        log_candidates = "/var/log/nginx/access.log"

    safe_lines = max(10, min(500, lines))
    if status_filter and re.match(r"^[0-9A-Za-z_|:.-]+$", status_filter):
        cmd = f"tail -n {safe_lines * 3} {log_candidates} 2>/dev/null | grep -E '{status_filter}' | tail -n {safe_lines}"
    else:
        cmd = f"tail -n {safe_lines} {log_candidates} 2>/dev/null"

    try:
        client = _connect_node(db, node, timeout=6)
        try:
            _, out, err = _exec(client, cmd, timeout=10)
            return {"ok": True, "content": out or err or "(No matching log lines)"}
        finally:
            client.close()
    except Exception as exc:
        return {"ok": False, "content": f"SSH log fetch failed: {exc}"}
