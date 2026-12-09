# OpenLB Enterprise Platform

全开源双引擎负载均衡统一控制平台，原生纳管 **HAProxy + Nginx + Keepalived (VRRP)** 集群，基于 `FastAPI + SQLAlchemy + Paramiko + React + TypeScript` 构建。

## 核心能力特性

1. **免侵入双引擎集群纳管**：通过 SSH/SFTP 直连存量物理机或虚拟机上的 HAProxy / Nginx / Keepalived 节点，自动探测引擎版本、服务状态、VIP 归属节点及远端配置 SHA256 漂移检测，支持将已有 `haproxy.cfg` / `nginx.conf` 反向解析导入。
2. **表单编排 + 源码微调双模同构**：统一抽象 L4/L7 监听器、域名/路径/IP 黑白名单/限流策略与 Upstream 服务池；同时完整保留 HAProxy 原生配置与 Nginx 模块化 `openlb_routes.conf` / `openlb_upstreams.conf` 专家视图。
3. **零闪断排空摘流与动态调权**：
   - HAProxy：经 Admin Runtime Socket（`socat`）毫秒级执行 `READY` / `DRAIN` / `MAINT` 状态切换与动态改权重，无需重启或重载进程；
   - Nginx：局部原子重写独立 `openlb_upstreams.conf` 片段 -> `nginx -t` 预检 -> `nginx -s reload` 平滑排空重载。
4. **四段式事务发布中心（备机先行 + 秒级自动回滚）**：变更前生成 Git 风格 Unified Diff；推送时优先发布 Backup 节点并通过远端 `haproxy -c -f` / `nginx -t` 强校验后再推送 Master；任一环节失败自动回滚已更新节点并保留完整快照历史。
5. **Keepalived VRRP 高可用协同**：自动生成带本地进程探活脚本（`chk_haproxy` / `chk_nginx`）的 MASTER / BACKUP `keepalived.conf`，实时标识 VIP 归属并检测异常漂移。
6. **跨引擎 SSL 证书中心**：支持上传 PEM 或签发内网自签证书，AES-256-GCM 静态加密托管；分发时自动为 Nginx 拆分为 `fullchain.pem + privkey.pem`，为 HAProxy 拼接为单文件 `combined.pem`。
7. **可观测与夜莺对接**：内置可视化流量拓扑图、远端按状态码（如 `502|504`）过滤日志查看，并统一暴露 `/api/metrics/prometheus` 指标端点，直接接入夜莺（Nightingale）或 Prometheus。

## 一键部署 (Docker Compose)

```bash
cp .env.example .env
docker compose up -d --build
```

访问 `http://<SERVER_IP>:8060`，初始默认账号 `admin` / `Admin@123456`。

## 本地运行与测试

```bash
# 后端测试与单端口运行（托管 web 构建产物）
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m pytest -v
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8060

# 前端开发与打包至 backend/static_dist
cd web
npm install
npm run build:backend
```
