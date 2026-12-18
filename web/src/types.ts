export interface User {
  id: number
  username: string
  display_name: string
  role: string
  role_name: string
  permissions: string[]
  scope_type: 'all' | 'groups' | 'instances'
  scope_values: string[]
  is_active: boolean
  last_login_at: string | null
  created_at: string
}

export interface PermissionItem {
  code: string
  label: string
}

export interface PermissionGroup {
  group: string
  items: PermissionItem[]
}

export interface RoleItem {
  id: number
  code: string
  name: string
  description: string
  is_builtin: boolean
  permissions: string[]
  user_count: number
  created_at: string | null
}

export interface CredentialItem {
  id: number
  name: string
  cred_type: 'ssh_password' | 'ssh_key'
  username: string
  has_secret: boolean
  description: string
  created_by: string
  created_at: string
}

export interface LBNodeItem {
  id: number
  cluster_id: number
  name: string
  address: string
  ssh_port: number
  ssh_user: string
  auth_method: 'password' | 'key' | 'credential'
  has_secret: boolean
  credential_id: number | null
  role: 'master' | 'backup' | 'standalone'
  vrrp_priority: number
  config_path: string
  snippets_dir: string
  admin_socket: string
  stub_status_url: string
  status: string
  engine_version: string
  service_active: boolean
  vip_holder: boolean
  config_sha256: string
  drift_detected: boolean
  drift_remote_content: string
  active_conns: number
  req_rate: number
  err_5xx_count: number
  in_mbps: number
  out_mbps: number
  last_error: string
  last_checked_at: string | null
}

export interface LBClusterItem {
  id: number
  name: string
  engine: 'haproxy' | 'nginx'
  detected_engine_version?: string
  environment: string
  description: string
  keepalived_enabled: boolean
  vip_address: string
  vip_cidr: number
  vrrp_router_id: number
  vrrp_interface: string
  vip_holder_node: string
  vip_failover_active?: boolean
  global_custom_snippet: string
  config_version: number
  node_count: number
  online_node_count: number
  drift_node_count: number
  pool_count: number
  listener_count: number
  nodes: LBNodeItem[]
  created_at: string | null
}

export interface BackendServerItem {
  id: number
  pool_id: number
  name: string
  address: string
  port: number
  weight: number
  maxconn: number
  state: 'ready' | 'drain' | 'maint'
  is_backup: boolean
  check_enabled: boolean
  runtime_status: string
  active_sessions: number
  check_duration_ms: number
  last_check_reason: string
}

export interface UpstreamPoolItem {
  id: number
  cluster_id: number
  name: string
  protocol: 'http' | 'tcp'
  balance_algo: 'roundrobin' | 'leastconn' | 'source' | 'uri'
  health_check_type: 'http' | 'tcp' | 'none'
  health_check_uri: string
  health_check_interval: number
  health_check_fall: number
  health_check_rise: number
  keepalive_conns: number
  extra_options: string
  servers: BackendServerItem[]
}

export interface ListenerRouteItem {
  id: number
  cluster_id: number
  name: string
  protocol: 'http' | 'https' | 'tcp'
  bind_address: string
  bind_port: number
  domains: string
  path_prefix: string
  acl_rules: string
  default_pool_id: number | null
  certificate_id: number | null
  ssl_redirect: boolean
  http2_enabled: boolean
  websocket_enabled: boolean
  proxy_protocol: boolean
  rate_limit_rps: number
  ip_whitelist: string
  ip_blacklist: string
  custom_directives: string
  enabled: boolean
}

export interface SSLCertificateItem {
  id: number
  name: string
  domains: string
  issuer: string
  not_before: string | null
  not_after: string | null
  days_remaining: number | null
  source: string
  auto_renew: boolean
  created_by: string
  created_at: string | null
}

export interface SnapshotItem {
  id: number
  cluster_id: number
  version: number
  engine: string
  status: string
  canary_mode: boolean
  diff_summary: string
  publish_log: string
  rendered_config: string
  triggered_by: string
  created_at: string | null
}

export interface NotifyChannelItem {
  id: number
  name: string
  channel_type: 'wecom' | 'dingtalk' | 'feishu' | 'webhook'
  masked_url: string
  enabled: boolean
  on_drift: boolean
  on_failover: boolean
  on_publish_fail: boolean
}

export interface AuditLogItem {
  id: number
  username: string
  client_ip: string
  action: string
  action_label?: string
  resource: string
  resource_label?: string
  detail: string
  detail_label?: string
  status: string
  created_at: string | null
}

export interface PortMetricMember {
  id: number
  name: string
  share: number
  bw_mbps: number
  conns: number
  rt_ms: number
  status: string
}

export interface PortMetricItem {
  key: string
  listener_id: number
  cluster_id: number
  cluster_name: string
  engine: string
  group: string
  listener_name: string
  protocol: string
  endpoint: string
  in_mbps: number
  out_mbps: number
  qps: number
  active_conns: number
  ok_rate: string
  err_5xx: number
  load_pct: number
  spark: number[]
  in_series: number[]
  out_series: number[]
  qps_series: number[]
  conns_series?: number[]
  members: PortMetricMember[]
}

export interface InstanceMetricBrief {
  in_mbps: number
  out_mbps: number
  qps: number
  active_conns: number
  spark: number[]
}

export interface PortMetricsResponse {
  range: '15m' | '1h' | '6h' | '24h'
  cluster_count: number
  time_labels: string[]
  summary: {
    in_mbps: number
    out_mbps: number
    qps: number
    active_conns: number
    in_series: number[]
    out_series: number[]
    qps_series: number[]
    conns_series?: number[]
  }
  ports: PortMetricItem[]
  instances: Record<string, InstanceMetricBrief>
}
