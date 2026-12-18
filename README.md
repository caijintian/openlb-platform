<div align="center">

<img src="web/public/favicon.svg" alt="OpenLB Logo" width="64" height="64" />

# OpenLB UI

**免侵入、零配置感知的开源双引擎负载均衡统一控制平面**

原生统一纳管 **HAProxy + Nginx + Keepalived (VRRP)** 高可用集群

[![Backend](https://img.shields.io/badge/Backend-FastAPI%20%7C%20SQLAlchemy%20%7C%20Paramiko-0064c8?style=flat-square)](#技术栈)
[![Frontend](https://img.shields.io/badge/Frontend-React%2018%20%7C%20TypeScript%20%7C%20Ant%20Design%205-009a29?style=flat-square)](#技术栈)
[![Engines](https://img.shields.io/badge/Engines-HAProxy%20%7C%20Nginx%20%7C%20Keepalived-6b21a8?style=flat-square)](#双引擎能力对比)
[![Metrics](https://img.shields.io/badge/Prometheus-55%20Metric%20Families-d46b08?style=flat-square)](#prometheus--夜莺监控接入)

[界面预览](#界面预览) · [架构原理](#架构原理) · [核心能力](#核心能力) · [快速部署](#快速部署) · [监控接入](#prometheus--夜莺监控接入) · [目录结构](#目录结构)

</div>

---

## 项目简介

OpenLB 面向生产环境与企业私有云/混合云基础设施设计，通过 **Agentless（SSH/SFTP）** 方式直接纳管存量 Linux 主机上的 **HAProxy**、**Nginx（含 OpenResty / Tengine / 源码编译目录）** 及 **Keepalived**。

平台遵循公有云 SLB/ALB 控制台交互范式，**向运维人员完全屏蔽底层配置文件路径、二进制位置、VRRP 主备角色与重载命令行**。接入节点只需填写主机 IP 与 SSH 凭据，平台即可自动识别引擎版本、Keepalived VIP 归属与存量转发规则，并通过云端表单实现监听器、服务器组、SSL 证书与实时摘流排空的零中断自动化闭环。

---

## 界面预览

### 监听管理与原地后端排障
> 统一管理 L4（TCP）与 L7（HTTP / HTTPS）监听规则，自动映射实例真实 VIP，内嵌后端成员健康比率与延迟，支持原地侧滑调权与摘流。

![监听管理控制台](docs/images/listeners.png)

### 节点全自动探测与 Keepalived VIP 主备对账
> 兼容源码编译路径（如 `/usr/local/nginx/sbin/nginx`），无需手工指定主备角色，自动持续追踪 VIP 实时承载节点与主备漂移状态。

![节点与 VIP 状态管理](docs/images/nodes-vip.png)

### 交互式四级流量链路拓扑
> 直观呈现「接入节点 -> 监听器 -> 后端服务器组 -> 后端成员」完整转发链路，支持单监听聚焦、异常链路一键隔离、协议着色及实时状态变更。

![流量链路拓扑](docs/images/topology.png)

---

## 架构原理

```mermaid
flowchart LR
    UI["Web 控制台 (React + AntD 5)"] -->|HTTPS / REST + JWT| API["OpenLB 控制面 (FastAPI)"]
    PROM["Prometheus / Nightingale"] -->|"/metrics (55 指标族)"| API

    API -->|"APScheduler 15s 巡检"| SSH["Agentless SSH/SFTP 驱动"]
    API -->|"非破坏式渲染 + 备机先验回滚"| SSH
    API -->|"AES-256-GCM 凭据/证书托管"| DB[("SQLite / PostgreSQL")]

    SSH -->|"Runtime Socket / reload"| HAP["HAProxy + Keepalived 集群"]
    SSH -->|"nginx -t / -s reload / 探活"| NGX["Nginx + Keepalived 集群"]
```

---

## 核心能力

| 领域 | 能力说明 |
| --- | --- |
| **全自动环境发现** | 通过 `/proc/<pid>/exe`、`systemctl cat` 与常见编译目录自动定位二进制与主配置文件，兼容 `/etc/nginx`、`/usr/local/nginx`、OpenResty、Tengine；自动识别并对齐 `http` / `stream` 模块目录与 HAProxy Admin Socket。 |
| **Keepalived 主备对账** | 自动扫描 `keepalived.conf`（支持 `-f` 启动参数及自定义路径）与网卡挂载 VIP，跨节点实时对账 `主节点 · VIP 承载` / `备机接管` / `热备待命`，彻底免除手工填写 VRRP 优先级与角色。 |
| **存量配置反向解析** | 首次接入节点自动解析已有 `haproxy.cfg`、`nginx.conf`、`conf.d/*.conf` 与 `stream/*.conf`（含 `listen` 合并块），无损纳入结构化监听与服务器组列表。 |
| **零中断变更热生效** | 新增/修改监听器与后端成员后自动合并宿主基线配置，优先在备机执行 `haproxy -c -f` / `nginx -t` 预检并平滑重载；任一节点校验失败即秒级自动回滚。 |
| **动态调权与实时探活** | HAProxy 经 Unix Socket 毫秒级执行 `READY` / `DRAIN` / `MAINT` 与权重调整；Nginx 支持平台片段及导入外部 `upstream` 原地改权热重载，并由主节点并发探测后端连通性与响应延迟（ms）。 |
| **可观测与审计追溯** | 首页提供吞吐带宽 / 活跃连接 / 实时 QPS 三维度趋势图与端口排行；支持 `Ctrl+K` 全资源检索、远端访问/错误日志在线拉取过滤，以及全中文语义化操作审计与 CSV 导出。 |
| **跨引擎 SSL 证书中心** | 支持一键签发（自动提取实例 VIP/节点 IP/域名写入 SAN）、文件上传（`.crt`/`.key`/`.ca-bundle`）及 PEM 导入，按目标引擎自动转换格式并全节点分发重载。 |
| **细粒度 RBAC 权限控制** | 内置 6 个标准运维角色 + 自定义角色 CRUD + 18 项功能权限矩阵 + 按负载均衡实例或分组进行资源访问隔离。 |

---

## 双引擎能力对比

| 功能特性 | HAProxy | Nginx / OpenResty / Tengine |
| --- | --- | --- |
| 自动路径与版本识别 | 支持系统包与自定义 `-f` 多配置文件 | 支持 `/etc/nginx`、`/usr/local/nginx` 等源码路径 |
| 协议支持 | L4 TCP / L7 HTTP / HTTPS 卸载 | L4 TCP (`stream`) / L7 HTTP / HTTPS / WebSocket |
| 变更发布机制 | 非破坏式区块合并 + `haproxy -c` 预检 | 模块化 `conf.d` + `stream` 分离 + `nginx -t` 预检 |
| 免重启摘流 / 调权 | Admin Unix Socket 毫秒级原地调控 | 重写 upstream 片段（含存量外部 `.conf`）+ 热重载 |
| 后端健康探测 | Socket `show stat` 实时会话与检查耗时 | 主节点并发 TCP 探活 + 延迟采集 + VTS JSON 融合 |
| 证书下发格式 | 自动合并 `combined.pem` | 自动拆分 `fullchain.pem` + `privkey.pem` |

---

## 技术栈

- **后端控制面**：Python 3.11+、FastAPI、SQLAlchemy 2、APScheduler、Paramiko、Cryptography、Pytest
- **前端控制台**：React 18、TypeScript、Vite 6、Ant Design 5、Tailwind CSS

---

## 快速部署

### 方式一：Linux 单文件二进制部署（推荐，免 Node.js / 免 Python）

单文件二进制内置完整前端控制台、后端控制面与 Python 运行时，提供 `amd64`（x86_64）与 `arm64`（aarch64）双架构发行包，开箱即用：

**1. 解压并直接运行：**

```bash
# 自动识别 x86_64 (amd64) 或 aarch64 (arm64) 并下载最新发行包
ARCH=$(uname -m | sed -e 's/x86_64/amd64/' -e 's/aarch64/arm64/')
curl -LO "https://github.com/caijintian/openlb-platform/releases/latest/download/openlb-linux-${ARCH}.tar.gz"
tar -xzf "openlb-linux-${ARCH}.tar.gz"
cd "openlb-linux-${ARCH}"

cp .env.example .env
# 生产环境请务必修改 .env 中的 MASTER_KEY、JWT_SECRET 与管理员密码
chmod +x ./openlb
./openlb --host 0.0.0.0 --port 8060
```

常用启动参数：`./openlb --host 0.0.0.0 --port 8060 --data-dir /opt/openlb/data --env-file /opt/openlb/.env`（可执行 `./openlb --help` 或 `./openlb --version` 查看帮助与版本）。

启动后访问 `http://<SERVER_IP>:8060`，初始管理员默认凭据为 `admin` / `admin`。

**2. 注册 systemd 后台常驻服务（生产推荐）：**

```bash
sudo mkdir -p /opt/openlb/data
sudo cp openlb .env.example openlb.service /opt/openlb/
sudo cp /opt/openlb/.env.example /opt/openlb/.env
sudo cp /opt/openlb/openlb.service /etc/systemd/system/openlb.service

sudo systemctl daemon-reload
sudo systemctl enable --now openlb
sudo systemctl status openlb --no-pager
```

**3. 如需在 Linux 主机自行编译单文件二进制：**

```bash
chmod +x scripts/build_linux_binary.sh
bash scripts/build_linux_binary.sh
# 产物输出至 dist/openlb-linux-amd64.tar.gz、dist/openlb-linux-amd64 与 dist/checksums.txt
```

推送版本标签（例如 `git tag v1.0.0 && git push origin v1.0.0`）或在 GitHub Actions 手动触发 `.github/workflows/release.yml`，也会自动构建并发布 Linux 二进制发行包。

### 方式二：Docker Compose 一键启动

```bash
git clone git@github.com:caijintian/openlb-platform.git
cd openlb-platform

cp .env.example .env
# 生产环境请务必修改 .env 中的 MASTER_KEY、JWT_SECRET 与管理员密码
docker compose up -d --build
```

启动后访问 `http://<SERVER_IP>:8060`，初始管理员默认凭据：
- **用户名**：`admin`
- **密码**：`admin`

### 运行后端自动化测试

```bash
cd backend
pytest -v
```

### 环境变量说明（`.env.example`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `OPENLB_PORT` | `8060` | 对外暴露的控制台与 API 服务端口 |
| `MASTER_KEY` | 示例占位值 | 用于加密存储 SSH 密码/私钥、SSL 私钥与 VRRP 密码的主密钥 |
| `JWT_SECRET` | 示例占位值 | 登录态 JWT 签名密钥 |
| `JWT_EXPIRE_MINUTES` | `720` | 登录 Token 有效期（分钟） |
| `ADMIN_USERNAME` | `admin` | 首次启动初始化的超级管理员账号 |
| `ADMIN_PASSWORD` | `admin` | 首次启动初始化的超级管理员密码 |
| `DATABASE_URL` | 留空（默认 SQLite） | 可选 PostgreSQL 连接串，如 `postgresql+psycopg://user:pass@host:5432/openlb` |

---

## Prometheus / 夜莺监控接入

OpenLB 原生提供免鉴权的标准指标抓取端点：
- `GET http://<OPENLB_HOST>:8060/metrics`
- `GET http://<OPENLB_HOST>:8060/api/metrics/prometheus`

### Prometheus 抓取配置示例

```yaml
scrape_configs:
  - job_name: openlb-control-plane
    scrape_interval: 15s
    metrics_path: /metrics
    static_configs:
      - targets: ["<OPENLB_HOST>:8060"]
```

### 导出指标维度（共 55 个指标族）

| 维度 | 代表指标 |
| --- | --- |
| **控制面状态** | `openlb_control_plane_up`、`openlb_control_plane_uptime_seconds`、`openlb_inventory_total`、`openlb_scrape_duration_seconds` |
| **集群与 HA 漂移** | `openlb_cluster_info`、`openlb_cluster_nodes_online`、`openlb_cluster_vip_active`、`openlb_cluster_vip_failover_active`、`openlb_cluster_config_version` |
| **节点运行与带宽** | `openlb_node_up`、`openlb_node_service_active`、`openlb_node_vip_holder`、`openlb_node_config_drift`、`openlb_node_inbound_mbps`、`openlb_node_outbound_mbps`、`openlb_node_requests_per_second` |
| **监听端口级负载** | `openlb_listener_enabled`、`openlb_listener_active_connections`、`openlb_listener_inbound_mbps`、`openlb_listener_outbound_mbps`、`openlb_listener_http_5xx_errors`、`openlb_listener_load_percent` |
| **后端组与成员探活** | `openlb_pool_health_ratio`、`openlb_pool_servers_healthy`、`openlb_pool_servers_down`、`openlb_backend_server_up`、`openlb_backend_server_weight`、`openlb_backend_server_check_duration_ms` |
| **SSL 证书有效期** | `openlb_ssl_cert_days_remaining`、`openlb_ssl_cert_valid`、`openlb_ssl_cert_expiring_soon` |
| **发布与审计治理** | `openlb_config_releases_total`、`openlb_audit_events_total`、`openlb_audit_events_last_24h`、`openlb_notify_channels_enabled_total` |

### 推荐告警 PromQL

```promql
# Keepalived VIP 发生主备漂移接管
openlb_cluster_vip_failover_active == 1

# Keepalived VIP 未挂载到任何在线节点
openlb_cluster_vip_active == 0

# 后端服务器组全部成员不可用
openlb_pool_health_ratio == 0 and openlb_pool_servers_total > 0

# 上线态后端成员实时探活异常
openlb_backend_server_up == 0 and openlb_backend_server_ready == 1

# 节点离线或超过 120s 未完成巡检
openlb_node_up == 0 or (time() - openlb_node_last_probe_timestamp_seconds > 120)

# SSL 证书剩余有效期不足 30 天
openlb_ssl_cert_expiring_soon == 1
```

---

## 目录结构

```text
openlb-platform/
├── backend/
│   ├── app/
│   │   ├── main.py                      # FastAPI 入口、静态资源托管与 /metrics 路由
│   │   ├── config.py                    # 环境变量与运行参数配置
│   │   ├── database.py                  # SQLAlchemy 引擎与轻量列迁移
│   │   ├── models.py                    # 集群、节点、监听、后端组、证书、RBAC 数据模型
│   │   ├── schemas.py                   # Pydantic 请求校验模型
│   │   ├── security.py                  # JWT 认证、18 项权限定义与实例作用域校验
│   │   ├── routers/                     # 认证/RBAC、实例/节点、转发规则、证书、可观测路由
│   │   └── services/                    # SSH 引擎驱动、配置渲染解析、巡检采样、Prometheus 导出
│   ├── openlb_cli.py                    # 单文件二进制与 CLI 启动入口
│   ├── tests/                           # 生命周期、RBAC、解析器与 HA 对账自动化测试
│   ├── pytest.ini
│   └── requirements.txt
├── web/
│   ├── public/                          # OpenLB SVG / ICO 图标资源
│   └── src/
│       ├── api/client.ts                # Axios 客户端与鉴权拦截
│       ├── components/                  # 控制台布局与可复用语义/图表/拓扑组件
│       ├── context/                     # 登录上下文与实例状态上下文
│       └── pages/                       # 监控、实例、监听、后端组、证书、凭据、审计与权限页
├── scripts/
│   ├── build_linux_binary.sh            # Linux 单文件二进制一键构建脚本
│   └── openlb.service                   # systemd 守护进程服务模板
├── .github/workflows/release.yml        # GitHub Actions Linux 二进制自动构建发布流水线
├── docs/images/                         # README 控制台实机截图
├── Dockerfile
├── docker-compose.yaml
└── .env.example
```
