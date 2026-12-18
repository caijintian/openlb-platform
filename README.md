# OpenLB Enterprise Platform

全开源双引擎负载均衡统一控制平台，原生纳管 **HAProxy + Nginx + Keepalived (VRRP)** 集群，基于 `FastAPI + SQLAlchemy + Paramiko + React + TypeScript` 构建，采用公有云控制台交互规范，面向运维人员屏蔽底层配置与主备切换细节。

## 核心能力特性

1. **免侵入全自动发现与主备对账**：
   - 通过 SSH/SFTP 直连存量物理机或虚拟机上的 HAProxy / Nginx / Keepalived 节点，自动定位实际二进制可执行程序（兼容 `/usr/local/nginx/sbin/nginx` 等非默认 `$PATH` 编译目录）、标准版本号、主配置文件及 `conf.d` / `stream` 目录。
   - 自动扫描 Keepalived VIP、VRID、绑定网卡与 VRRP 优先级，并在节点接入、定时巡检时集群级对账 `VIP 承载` / `备机接管` / `热备待命` 状态。
   - 自动反解析存量 `haproxy.cfg`、`nginx.conf`、`conf.d/*.conf` 及 `stream/*.conf` 为平台监听器与后端服务器组。
2. **变更即热加载生效**：
   - 创建/修改/启停监听器、增删后端成员或修改健康检查参数后，平台自动非破坏式合并远端基线配置，备机先行预检（`haproxy -c -f` / `nginx -t`）并零中断重载，失败自动秒级回滚。
3. **零闪断动态调权、排空与后端实时探活**：
   - **HAProxy**：经 Admin Unix Socket 毫秒级执行 `READY` / `DRAIN` / `MAINT` 状态切换与动态权重调节，实时拉取后端会话与检查耗时。
   - **Nginx**：支持平台托管配置及已导入外部 `upstream` 代码块的原地无损改权/下线并热重载，主节点并发主动探测后端连通性与延迟（ms）。
4. **公有云控制台与实时可观测**：
   - 全局 `Ctrl+K` 全资源检索（实例 / VIP / 监听端口 / 域名 / 后端 IP）、多维度（吞吐带宽 / 活跃连接 / 实时 QPS）趋势图表、监听页原地后端排障抽屉与交互式流量链路拓扑。
   - 全中文语义化操作审计日志（支持 CSV 导出与 JSON 上下文详情）与远端访问/错误日志多路径自适应拉取。
5. **跨引擎 SSL 证书与 SSH 凭据托管**：
   - 支持一键签发、文件上传（`.crt`/`.key`/`.ca-bundle`）及 PEM 导入，AES-256-GCM 静态加密托管；分发至 Nginx 自动拆分 `fullchain/privkey`，分发至 HAProxy 自动合并 `combined.pem`。
6. **细粒度 RBAC 权限与 Prometheus 全维度指标**：
   - 内置 6 个标准运维角色 + 自定义角色 CRUD + 18 项操作权限矩阵 + 按实例/分组资源作用域隔离。
   - 原生暴露 `/metrics` 与 `/api/metrics/prometheus`，输出覆盖控制面、VIP 高可用、节点流量、监听端口、后端组健康率、成员探活延迟、证书临期与发布审计等 55 个 Prometheus 标准指标族，直接对接 Prometheus / 夜莺（Nightingale）。

## 一键部署 (Docker Compose)

```bash
cp .env.example .env
docker compose up -d --build
```

访问 `http://<SERVER_IP>:8060`，初始默认管理员账号：`admin` / `admin`（可在 `.env` 中通过 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 修改）。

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
