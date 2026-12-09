"""Dual-engine config renderer (HAProxy, Nginx, Keepalived), unified diff, and legacy config parser."""

import difflib
import hashlib
import re
from typing import Dict, List, Tuple

from sqlalchemy.orm import Session

from ..models import BackendServer, LBCluster, LBNode, ListenerRoute, SSLCertificate, UpstreamPool


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_unified_diff(old_text: str, new_text: str, label: str = "config") -> str:
    diff_lines = difflib.unified_diff(
        (old_text or "").splitlines(),
        (new_text or "").splitlines(),
        fromfile=f"a/{label} (current)",
        tofile=f"b/{label} (staged)",
        lineterm="",
    )
    return "\n".join(diff_lines)


def _safe_ident(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]", "_", raw.strip())
    return cleaned or "default"


def render_haproxy_config(db: Session, cluster: LBCluster) -> str:
    """Render production-grade haproxy.cfg with Admin Runtime Socket, ACLs, health checks, and stick-tables."""
    pools = (
        db.query(UpstreamPool)
        .filter(UpstreamPool.cluster_id == cluster.id)
        .order_by(UpstreamPool.id.asc())
        .all()
    )
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id == cluster.id, ListenerRoute.enabled.is_(True))
        .order_by(ListenerRoute.id.asc())
        .all()
    )
    pool_map = {p.id: p for p in pools}
    cert_map = {
        c.id: c
        for c in db.query(SSLCertificate).all()
    }

    lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Cluster: {cluster.name} ({cluster.environment})",
        f"# Revision: v{cluster.config_version}",
        "",
        "global",
        "    log /dev/log local0",
        "    log /dev/log local1 notice",
        "    maxconn 65535",
        "    stats socket /run/haproxy/admin.sock mode 660 level admin expose-fd listeners",
        "    stats timeout 30s",
        "    daemon",
        "    ssl-default-bind-ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384",
        "    ssl-default-bind-options ssl-min-ver TLSv1.2 no-tls-tickets",
    ]
    if cluster.global_custom_snippet.strip():
        for extra_ln in cluster.global_custom_snippet.strip().splitlines():
            lines.append(f"    {extra_ln}")

    lines.extend(
        [
            "",
            "defaults",
            "    log     global",
            "    mode    http",
            "    option  httplog",
            "    option  dontlognull",
            "    option  redispatch",
            "    retries 3",
            "    timeout connect 5s",
            "    timeout client  60s",
            "    timeout server  60s",
            "    timeout http-keep-alive 15s",
            "",
            "listen openlb_stats",
            "    bind 127.0.0.1:8404",
            "    mode http",
            "    stats enable",
            "    stats uri /stats",
            "    stats refresh 10s",
            "",
        ]
    )

    for lr in listeners:
        fe_name = f"fe_{_safe_ident(lr.name)}"
        mode = "tcp" if lr.protocol == "tcp" else "http"
        bind_parts = [f"{lr.bind_address or '0.0.0.0'}:{lr.bind_port}"]
        if lr.protocol == "https":
            cert_obj = cert_map.get(lr.certificate_id) if lr.certificate_id else None
            cert_slug = _safe_ident(cert_obj.name) if cert_obj else "default"
            bind_parts.append(f"ssl crt /etc/haproxy/certs/{cert_slug}.pem")
            if lr.http2_enabled:
                bind_parts.append("alpn h2,http/1.1")
        if lr.proxy_protocol:
            bind_parts.append("accept-proxy")

        lines.append(f"frontend {fe_name}")
        lines.append(f"    bind {' '.join(bind_parts)}")
        lines.append(f"    mode {mode}")
        if mode == "tcp":
            lines.append("    option tcplog")
        else:
            lines.append("    option forwardfor")
            if lr.ssl_redirect and lr.protocol == "http":
                lines.append("    http-request redirect scheme https code 301 unless { ssl_fc }")

        # IP Access Control
        if lr.ip_blacklist.strip():
            ips = " ".join(x.strip() for x in lr.ip_blacklist.replace(",", " ").split() if x.strip())
            if ips:
                lines.append(f"    acl blocked_src src {ips}")
                lines.append("    tcp-request connection reject if blocked_src" if mode == "tcp" else "    http-request deny if blocked_src")
        if lr.ip_whitelist.strip():
            ips = " ".join(x.strip() for x in lr.ip_whitelist.replace(",", " ").split() if x.strip())
            if ips:
                lines.append(f"    acl allowed_src src {ips}")
                lines.append("    tcp-request connection reject if !allowed_src" if mode == "tcp" else "    http-request deny if !allowed_src")

        # Rate limit via stick-table
        if lr.rate_limit_rps > 0 and mode == "http":
            lines.append("    stick-table type ip size 100k expire 30s store http_req_rate(10s)")
            lines.append("    http-request track-sc0 src")
            lines.append(f"    http-request deny deny_status 429 if {{ sc_http_req_rate(0) gt {lr.rate_limit_rps * 10} }}")

        # Domain / path routing ACLs
        if mode == "http" and lr.domains.strip():
            dom_list = " ".join(d.strip() for d in lr.domains.replace(",", " ").split() if d.strip())
            lines.append(f"    acl host_match hdr(host) -i {dom_list}")
        if mode == "http" and lr.path_prefix.strip() and lr.path_prefix.strip() != "/":
            lines.append(f"    acl path_match path_beg {lr.path_prefix.strip()}")

        if lr.acl_rules.strip():
            for rule_ln in lr.acl_rules.strip().splitlines():
                lines.append(f"    {rule_ln}")

        if lr.custom_directives.strip():
            for cust_ln in lr.custom_directives.strip().splitlines():
                lines.append(f"    {cust_ln}")

        if lr.default_pool_id and lr.default_pool_id in pool_map:
            be_name = f"be_{_safe_ident(pool_map[lr.default_pool_id].name)}"
            lines.append(f"    default_backend {be_name}")
        lines.append("")

    for pool in pools:
        be_name = f"be_{_safe_ident(pool.name)}"
        mode = "tcp" if pool.protocol == "tcp" else "http"
        algo_map = {
            "roundrobin": "roundrobin",
            "leastconn": "leastconn",
            "source": "source",
            "uri": "uri",
        }
        lines.append(f"backend {be_name}")
        lines.append(f"    mode {mode}")
        lines.append(f"    balance {algo_map.get(pool.balance_algo, 'roundrobin')}")
        if pool.health_check_type == "http" and mode == "http":
            uri = pool.health_check_uri.strip() or "/"
            lines.append("    option httpchk")
            lines.append(f"    http-check send meth GET uri {uri}")
            lines.append("    http-check expect rstatus (2|3)[0-9][0-9]")
        elif pool.health_check_type == "tcp":
            lines.append("    option tcp-check")

        if pool.extra_options.strip():
            for opt_ln in pool.extra_options.strip().splitlines():
                lines.append(f"    {opt_ln}")

        servers = (
            db.query(BackendServer)
            .filter(BackendServer.pool_id == pool.id)
            .order_by(BackendServer.id.asc())
            .all()
        )
        for srv in servers:
            srv_ident = _safe_ident(srv.name)
            opts = [f"weight {srv.weight}"]
            if srv.maxconn > 0:
                opts.append(f"maxconn {srv.maxconn}")
            if srv.check_enabled and pool.health_check_type != "none":
                opts.append(
                    f"check inter {pool.health_check_interval}ms fall {pool.health_check_fall} rise {pool.health_check_rise}"
                )
            if srv.is_backup:
                opts.append("backup")
            if srv.state == "maint":
                opts.append("disabled")
            elif srv.state == "drain":
                opts.append("weight 0")
            lines.append(f"    server {srv_ident} {srv.address}:{srv.port} {' '.join(opts)}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def render_nginx_configs(db: Session, cluster: LBCluster) -> Tuple[str, str]:
    """Render modular Nginx configs: (openlb_routes.conf, openlb_upstreams.conf)."""
    pools = (
        db.query(UpstreamPool)
        .filter(UpstreamPool.cluster_id == cluster.id)
        .order_by(UpstreamPool.id.asc())
        .all()
    )
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id == cluster.id, ListenerRoute.enabled.is_(True))
        .order_by(ListenerRoute.id.asc())
        .all()
    )
    pool_map = {p.id: p for p in pools}
    cert_map = {c.id: c for c in db.query(SSLCertificate).all()}

    up_lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Nginx Upstreams | Cluster: {cluster.name}",
        f"# Revision: v{cluster.config_version}",
        "",
    ]

    for pool in pools:
        if pool.protocol != "http":
            continue
        up_name = f"up_{_safe_ident(pool.name)}"
        up_lines.append(f"upstream {up_name} {{")
        if pool.balance_algo == "leastconn":
            up_lines.append("    least_conn;")
        elif pool.balance_algo == "source":
            up_lines.append("    ip_hash;")
        elif pool.balance_algo == "uri":
            up_lines.append("    hash $request_uri consistent;")

        servers = (
            db.query(BackendServer)
            .filter(BackendServer.pool_id == pool.id)
            .order_by(BackendServer.id.asc())
            .all()
        )
        for srv in servers:
            flags = [f"weight={max(1, srv.weight)}"]
            if pool.health_check_type != "none" and srv.check_enabled:
                fail_sec = max(1, pool.health_check_interval // 1000)
                flags.append(f"max_fails={pool.health_check_fall} fail_timeout={fail_sec}s")
            if srv.is_backup:
                flags.append("backup")
            if srv.state in ("maint", "drain"):
                flags.append("down")
            up_lines.append(f"    server {srv.address}:{srv.port} {' '.join(flags)};")

        if pool.keepalive_conns > 0:
            up_lines.append(f"    keepalive {pool.keepalive_conns};")
        if pool.extra_options.strip():
            for ex in pool.extra_options.strip().splitlines():
                up_lines.append(f"    {ex}")
        up_lines.append("}")
        up_lines.append("")

    route_lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Nginx Routes | Cluster: {cluster.name}",
        f"# Revision: v{cluster.config_version}",
        "",
    ]
    if cluster.global_custom_snippet.strip():
        route_lines.extend(cluster.global_custom_snippet.strip().splitlines())
        route_lines.append("")

    # Rate limit zones
    for lr in listeners:
        if lr.protocol in ("http", "https") and lr.rate_limit_rps > 0:
            zone = f"rl_{_safe_ident(lr.name)}"
            route_lines.append(
                f"limit_req_zone $binary_remote_addr zone={zone}:10m rate={lr.rate_limit_rps}r/s;"
            )
    if any(lr.rate_limit_rps > 0 for lr in listeners):
        route_lines.append("")

    for lr in listeners:
        if lr.protocol == "tcp":
            continue
        listen_addr = f"{lr.bind_address}:{lr.bind_port}" if lr.bind_address not in ("", "0.0.0.0") else str(lr.bind_port)
        listen_flags = []
        if lr.protocol == "https":
            listen_flags.append("ssl")
            if lr.http2_enabled:
                listen_flags.append("http2")
        if lr.proxy_protocol:
            listen_flags.append("proxy_protocol")
        listen_directive = f"listen {listen_addr}" + (f" {' '.join(listen_flags)}" if listen_flags else "") + ";"

        server_names = " ".join(d.strip() for d in lr.domains.replace(",", " ").split() if d.strip()) or "_"
        route_lines.append("server {")
        route_lines.append(f"    {listen_directive}")
        route_lines.append(f"    server_name {server_names};")

        if lr.protocol == "https":
            cert_obj = cert_map.get(lr.certificate_id) if lr.certificate_id else None
            cert_slug = _safe_ident(cert_obj.name) if cert_obj else "default"
            route_lines.append(f"    ssl_certificate /etc/nginx/certs/{cert_slug}.fullchain.pem;")
            route_lines.append(f"    ssl_certificate_key /etc/nginx/certs/{cert_slug}.privkey.pem;")
            route_lines.append("    ssl_protocols TLSv1.2 TLSv1.3;")
            route_lines.append("    ssl_prefer_server_ciphers on;")

        if lr.ssl_redirect and lr.protocol == "http":
            route_lines.append("    return 301 https://$host$request_uri;")
            route_lines.append("}")
            route_lines.append("")
            continue

        if lr.ip_blacklist.strip():
            for ip in lr.ip_blacklist.replace(",", " ").split():
                if ip.strip():
                    route_lines.append(f"    deny {ip.strip()};")
        if lr.ip_whitelist.strip():
            for ip in lr.ip_whitelist.replace(",", " ").split():
                if ip.strip():
                    route_lines.append(f"    allow {ip.strip()};")
            route_lines.append("    deny all;")

        loc_path = lr.path_prefix.strip() or "/"
        route_lines.append(f"    location {loc_path} {{")
        if lr.rate_limit_rps > 0:
            zone = f"rl_{_safe_ident(lr.name)}"
            route_lines.append(f"        limit_req zone={zone} burst={max(5, lr.rate_limit_rps * 2)} nodelay;")

        if lr.default_pool_id and lr.default_pool_id in pool_map:
            up_name = f"up_{_safe_ident(pool_map[lr.default_pool_id].name)}"
            route_lines.append(f"        proxy_pass http://{up_name};")
            route_lines.append("        proxy_http_version 1.1;")
            route_lines.append("        proxy_set_header Host $host;")
            route_lines.append("        proxy_set_header X-Real-IP $remote_addr;")
            route_lines.append("        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;")
            route_lines.append("        proxy_set_header X-Forwarded-Proto $scheme;")
            if lr.websocket_enabled:
                route_lines.append("        proxy_set_header Upgrade $http_upgrade;")
                route_lines.append('        proxy_set_header Connection "upgrade";')
            else:
                route_lines.append('        proxy_set_header Connection "";')

        if lr.custom_directives.strip():
            for cust in lr.custom_directives.strip().splitlines():
                route_lines.append(f"        {cust}")
        route_lines.append("    }")
        route_lines.append("}")
        route_lines.append("")

    # Optional L4 TCP Stream block comment preview if TCP pools/listeners exist
    tcp_listeners = [lr for lr in listeners if lr.protocol == "tcp"]
    if tcp_listeners:
        route_lines.append("# --- L4 TCP Stream Snippet (include inside nginx.conf stream {} block) ---")
        for pool in pools:
            if pool.protocol != "tcp":
                continue
            up_name = f"stream_{_safe_ident(pool.name)}"
            route_lines.append(f"# upstream {up_name} {{")
            for srv in db.query(BackendServer).filter(BackendServer.pool_id == pool.id).all():
                down_flag = " down" if srv.state in ("maint", "drain") else ""
                route_lines.append(f"#     server {srv.address}:{srv.port} weight={max(1, srv.weight)}{down_flag};")
            route_lines.append("# }")
        for lr in tcp_listeners:
            if lr.default_pool_id and lr.default_pool_id in pool_map:
                up_name = f"stream_{_safe_ident(pool_map[lr.default_pool_id].name)}"
                route_lines.append(f"# server {{ listen {lr.bind_port}; proxy_pass {up_name}; }}")

    return "\n".join(route_lines).rstrip() + "\n", "\n".join(up_lines).rstrip() + "\n"


def render_keepalived_config(
    cluster: LBCluster,
    role: str,
    priority: int,
    auth_pass: str = "openlb88",
) -> str:
    """Render production keepalived.conf with local LB health check script."""
    proc_name = "haproxy" if cluster.engine == "haproxy" else "nginx"
    state = "MASTER" if role == "master" else "BACKUP"
    vip = f"{cluster.vip_address}/{cluster.vip_cidr}" if cluster.vip_address else "10.20.30.250/24"
    iface = cluster.vrrp_interface or "eth0"
    router_id = cluster.vrrp_router_id or 51
    safe_pass = (auth_pass or "openlb88")[:8]

    return f"""# Managed by OpenLB Control Plane | Keepalived ({state}) | Cluster: {cluster.name}
global_defs {{
    router_id OPENLB_{_safe_ident(cluster.name).upper()}_{state}
    enable_script_security
    script_user root
}}

vrrp_script chk_{proc_name} {{
    script "/usr/bin/killall -0 {proc_name}"
    interval 2
    weight -30
    fall 2
    rise 2
}}

vrrp_instance VI_{router_id} {{
    state {state}
    interface {iface}
    virtual_router_id {router_id}
    priority {priority}
    advert_int 1
    authentication {{
        auth_type PASS
        auth_pass {safe_pass}
    }}
    virtual_ipaddress {{
        {vip}
    }}
    track_script {{
        chk_{proc_name}
    }}
}}
"""


def parse_existing_haproxy_cfg(raw_cfg: str) -> Dict:
    """Parse existing haproxy.cfg into structured frontends, backends, and servers."""
    frontends: List[Dict] = []
    backends: List[Dict] = []
    section_type = ""
    current_obj = None

    for raw_line in raw_cfg.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        m_sec = re.match(r"^(frontend|backend|listen)\s+(\S+)", line)
        if m_sec:
            section_type = m_sec.group(1)
            sec_name = m_sec.group(2)
            if section_type == "frontend":
                current_obj = {"name": sec_name, "bind_port": 80, "protocol": "http", "default_backend": ""}
                frontends.append(current_obj)
            elif section_type == "backend":
                current_obj = {"name": sec_name, "protocol": "http", "balance": "roundrobin", "servers": []}
                backends.append(current_obj)
            elif section_type == "listen" and "stat" not in sec_name.lower():
                current_obj = {"name": sec_name, "protocol": "tcp", "balance": "roundrobin", "servers": [], "bind_port": 0}
                backends.append(current_obj)
            else:
                current_obj = None
            continue

        if not current_obj:
            continue

        if section_type == "frontend":
            m_bind = re.match(r"^bind\s+(\S+)", line)
            if m_bind:
                addr_port = m_bind.group(1)
                m_p = re.search(r":(\d+)", addr_port)
                if m_p:
                    current_obj["bind_port"] = int(m_p.group(1))
                if "ssl" in line:
                    current_obj["protocol"] = "https"
            elif line.startswith("mode tcp"):
                current_obj["protocol"] = "tcp"
            elif line.startswith("default_backend"):
                parts = line.split()
                if len(parts) >= 2:
                    current_obj["default_backend"] = parts[1]
        elif section_type in ("backend", "listen"):
            if line.startswith("mode tcp"):
                current_obj["protocol"] = "tcp"
            elif line.startswith("balance "):
                current_obj["balance"] = line.split()[1]
            elif line.startswith("server "):
                parts = line.split()
                if len(parts) >= 3 and ":" in parts[2]:
                    srv_name = parts[1]
                    host_p = parts[2].rsplit(":", 1)
                    try:
                        port = int(host_p[1])
                    except ValueError:
                        port = 80
                    weight = 100
                    m_w = re.search(r"\bweight\s+(\d+)", line)
                    if m_w:
                        weight = int(m_w.group(1))
                    state = "maint" if "disabled" in parts[3:] else "ready"
                    current_obj["servers"].append(
                        {
                            "name": srv_name,
                            "address": host_p[0],
                            "port": port,
                            "weight": weight,
                            "state": state,
                            "is_backup": "backup" in parts[3:],
                        }
                    )

    return {"frontends": frontends, "backends": backends}


def parse_existing_nginx_conf(raw_cfg: str) -> Dict:
    """Parse existing Nginx upstream and server blocks into structured records."""
    upstreams: List[Dict] = []
    servers: List[Dict] = []

    for m_up in re.finditer(r"upstream\s+([A-Za-z0-9_.-]+)\s*\{([^}]*)\}", raw_cfg, re.MULTILINE | re.DOTALL):
        up_name = m_up.group(1)
        body = m_up.group(2)
        algo = "roundrobin"
        if "least_conn" in body:
            algo = "leastconn"
        elif "ip_hash" in body:
            algo = "source"
        nodes = []
        for idx, m_srv in enumerate(re.finditer(r"server\s+([^\s;]+)([^;]*);", body)):
            addr_port = m_srv.group(1)
            flags = m_srv.group(2)
            if ":" in addr_port:
                host, port_str = addr_port.rsplit(":", 1)
                port = int(port_str) if port_str.isdigit() else 80
            else:
                host, port = addr_port, 80
            m_w = re.search(r"weight=(\d+)", flags)
            nodes.append(
                {
                    "name": f"{up_name}-node-{idx + 1}",
                    "address": host,
                    "port": port,
                    "weight": int(m_w.group(1)) if m_w else 100,
                    "state": "maint" if "down" in flags else "ready",
                    "is_backup": "backup" in flags,
                }
            )
        upstreams.append({"name": up_name, "balance": algo, "servers": nodes})

    for idx, m_s in enumerate(re.finditer(r"server\s*\{(.*?)\n\}", raw_cfg, re.MULTILINE | re.DOTALL)):
        body = m_s.group(1)
        m_listen = re.search(r"listen\s+([^;]+);", body)
        m_sname = re.search(r"server_name\s+([^;]+);", body)
        m_pass = re.search(r"proxy_pass\s+https?://([A-Za-z0-9_.-]+)", body)
        port = 80
        proto = "http"
        if m_listen:
            lt = m_listen.group(1)
            m_p = re.search(r"(\d+)", lt)
            if m_p:
                port = int(m_p.group(1))
            if "ssl" in lt:
                proto = "https"
        servers.append(
            {
                "name": f"site-{idx + 1}-{port}",
                "bind_port": port,
                "protocol": proto,
                "domains": m_sname.group(1).strip() if m_sname else "",
                "upstream": m_pass.group(1) if m_pass else "",
            }
        )

    return {"upstreams": upstreams, "servers": servers}
