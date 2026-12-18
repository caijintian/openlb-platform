"""Structured audit trail persistence and Chinese human-readable formatting."""

import re
from typing import Dict

from sqlalchemy.orm import Session

from ..models import AuditLog

ACTION_LABELS: Dict[str, str] = {
    "auth.login": "登录控制台",
    "user.create": "新建用户账号",
    "user.update": "修改用户账号",
    "user.delete": "删除用户账号",
    "role.create": "新建自定义角色",
    "role.update": "调整角色权限矩阵",
    "role.delete": "删除自定义角色",
    "credential.create": "新增 SSH 凭据",
    "credential.delete": "删除 SSH 凭据",
    "cluster.create": "新建负载均衡实例",
    "cluster.update": "修改负载均衡实例",
    "cluster.delete": "删除负载均衡实例",
    "cluster.probe": "巡检实例节点",
    "cluster.sync_remote": "同步节点存量配置",
    "cluster.import_config": "导入存量配置文件",
    "node.create": "接入计算节点",
    "node.update": "修改计算节点",
    "node.delete": "移除计算节点",
    "pool.create": "新建后端服务器组",
    "pool.update": "修改后端服务器组",
    "pool.delete": "删除后端服务器组",
    "server.create": "添加后端成员",
    "server.delete": "移除后端成员",
    "server.runtime_control": "实时流量调控",
    "listener.create": "新建监听规则",
    "listener.update": "修改监听规则",
    "listener.delete": "删除监听规则",
    "cert.upload": "上传 SSL 证书",
    "cert.upload_file": "上传 SSL 证书文件",
    "cert.quick_issue": "一键签发 SSL 证书",
    "cert.self_signed": "自定义签发 SSL 证书",
    "cert.sync": "分发 SSL 证书",
    "cert.delete": "删除 SSL 证书",
    "release.publish": "热加载同步配置",
    "release.rollback": "回滚历史配置版本",
    "notify.create": "新增告警通道",
    "notify.test": "测试告警通道",
    "notify.delete": "删除告警通道",
}

ROLE_MAP = {
    "admin": "超级管理员",
    "super_admin": "超级管理员",
    "net_admin": "网络基础设施管理员",
    "operator": "应用运维工程师",
    "sre_ops": "应用运维工程师",
    "traffic_duty": "发布值班员（流量调度）",
    "cert_sec": "安全与证书管理员",
    "viewer": "只读审计员",
    "auditor": "只读审计员",
}
ENGINE_MAP = {"haproxy": "HAProxy", "nginx": "Nginx"}
STATE_MAP = {"ready": "上线就绪", "drain": "平滑排空", "maint": "摘流维护"}
STATUS_MAP = {
    "published": "已发布",
    "staged": "仅预检暂存",
    "failed": "发布失败",
    "rolled_back": "已回滚",
}
CHANNEL_MAP = {
    "wecom": "企业微信",
    "dingtalk": "钉钉",
    "feishu": "飞书",
    "webhook": "自定义 Webhook",
}
CRED_TYPE_MAP = {"ssh_password": "SSH 密码", "ssh_key": "SSH 私钥"}


def format_audit_action(action: str) -> str:
    return ACTION_LABELS.get(action, action)


def format_audit_resource(resource: str) -> str:
    if not resource:
        return "-"
    if resource == "user":
        return "系统账号"
    m_sync = re.match(r"^cert:(.+)->cluster:(.+)$", resource)
    if m_sync:
        return f"证书 {m_sync.group(1)} -> 实例 {m_sync.group(2)}"
    m_rb = re.match(r"^cluster:([^:]+):from_v(\d+)_to_v(\d+)$", resource)
    if m_rb:
        return f"实例 {m_rb.group(1)}（v{m_rb.group(2)} -> v{m_rb.group(3)}）"
    m_ver = re.match(r"^cluster:([^:]+):v(\d+)$", resource)
    if m_ver:
        return f"实例 {m_ver.group(1)}（版本 v{m_ver.group(2)}）"

    prefix_map = {
        "user:": "账号 ",
        "role:": "角色 ",
        "cluster:": "实例 ",
        "node:": "节点 ",
        "pool:": "服务器组 ",
        "server:": "后端成员 ",
        "listener:": "监听器 ",
        "cred:": "SSH 凭据 ",
        "cert:": "SSL 证书 ",
        "notify:": "通知通道 ",
    }
    for prefix, label in prefix_map.items():
        if resource.startswith(prefix):
            return f"{label}{resource[len(prefix):]}"
    return resource


def format_audit_detail(action: str, detail: str) -> str:
    raw = (detail or "").strip()
    if not raw:
        return "-"
    if raw == "Invalid credentials":
        return "用户名或密码错误"
    if raw in CHANNEL_MAP:
        return f"通道类型：{CHANNEL_MAP[raw]}"
    if action == "node.create" and ":" in raw and "=" not in raw:
        return f"SSH 地址：{raw}"
    if action == "node.update" and "=" not in raw:
        return f"节点地址：{raw}"
    if action == "listener.create" and "=" not in raw:
        return f"监听端点：{raw}"

    parts = [p.strip() for p in raw.split(",") if p.strip()]
    translated = []
    for part in parts:
        if "=" not in part:
            translated.append(part)
            continue
        k, v = [x.strip() for x in part.split("=", 1)]
        if k == "role":
            translated.append(f"角色：{ROLE_MAP.get(v, v)}")
        elif k == "active":
            translated.append(f"启用状态：{'启用' if v == 'True' else '禁用'}")
        elif k == "nodes":
            translated.append(f"涉及节点：{v} 台")
        elif k == "engine":
            translated.append(f"引擎：{ENGINE_MAP.get(v.lower(), v)}")
        elif k == "type":
            translated.append(f"凭据类型：{CRED_TYPE_MAP.get(v, v)}")
        elif k == "from":
            translated.append(f"采集节点：{v}")
        elif k == "vip":
            translated.append(f"VIP：{v or '未配置'}")
        elif k == "pools":
            translated.append(f"服务器组：{v} 个")
        elif k == "servers":
            translated.append(f"后端成员：{v} 个")
        elif k == "listeners":
            translated.append(f"监听器：{v} 个")
        elif k == "domains":
            translated.append(f"域名/IP：{v}")
        elif k == "file":
            translated.append(f"上传文件：{v}")
        elif k == "synced":
            translated.append(f"自动下发节点：{'是' if v == 'True' else '否'}")
        elif k == "state":
            translated.append(f"目标状态：{STATE_MAP.get(v, v)}")
        elif k == "weight":
            translated.append(f"权重：{v}")
        elif k == "live":
            translated.append(f"热生效：{'是' if v == 'True' else '仅保存配置'}")
        elif k == "status":
            translated.append(f"执行结果：{STATUS_MAP.get(v, v)}")
        elif k == "dry_run":
            translated.append(f"仅语法预检：{'是' if v == 'True' else '否'}")
        elif k == "canary":
            translated.append(f"备机优先灰度：{'是' if v == 'True' else '否'}")
        elif k == "enabled":
            translated.append("已启用监听" if v == "True" else "已停用监听")
        elif k == "cluster":
            translated.append(f"所属实例 ID：{v}")
        else:
            translated.append(f"{k}：{v}")
    return "，".join(translated) if translated else raw


def write_audit(
    db: Session,
    username: str,
    action: str,
    resource: str = "",
    detail: str = "",
    status: str = "success",
    client_ip: str = "",
) -> None:
    log = AuditLog(
        username=username or "anonymous",
        client_ip=client_ip or "",
        action=action,
        resource=resource,
        detail=detail,
        status=status,
    )
    db.add(log)
    db.commit()
