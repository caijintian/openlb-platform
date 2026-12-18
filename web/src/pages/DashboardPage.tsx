import React, { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ReloadOutlined } from '@ant-design/icons'
import { Button, Space, Table } from 'antd'
import { api } from '../api/client'
import { SkylinePageHeader } from '../components/skyline/SkylinePageHeader'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import { useCluster } from '../context/ClusterContext'
import type { LBClusterItem } from '../types'

interface DashboardSummary {
  counts: {
    total_clusters: number
    haproxy_clusters: number
    nginx_clusters: number
    total_nodes: number
    online_nodes: number
    drift_nodes: number
    total_active_conns: number
    total_pools: number
    total_servers: number
    ready_servers: number
    drained_servers: number
    maint_servers: number
    total_listeners: number
    total_certs: number
    expiring_certs: number
  }
  recent_releases: {
    id: number
    cluster_id: number
    cluster_name: string
    engine: string
    version: number
    status: string
    triggered_by: string
    created_at: string | null
  }[]
  recent_audits: {
    id: number
    username: string
    action: string
    resource: string
    status: string
    client_ip: string
    created_at: string | null
  }[]
}

const MeterBar: React.FC<{
  label: string
  numerator: number
  denominator: number
  subText: string
  barColor: string
}> = ({ label, numerator, denominator, subText, barColor }) => {
  const pct = denominator > 0 ? Math.min(100, Math.round((numerator / denominator) * 100)) : 0
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[12px]">
        <span className="font-medium text-[#1f2329]">{label}</span>
        <span className="mono-num text-[#5c6470]">
          {numerator} / {denominator} ({pct}%)
        </span>
      </div>
      <div className="h-[6px] w-full overflow-hidden rounded-[1px] bg-[#ebeef5]">
        <div
          className="h-full transition-all"
          style={{ width: `${pct}%`, backgroundColor: barColor }}
        />
      </div>
      <div className="text-[11px] text-[#86909c]">{subText}</div>
    </div>
  )
}

export const DashboardPage: React.FC = () => {
  const { clusters, refreshClusters } = useCluster()
  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [loading, setLoading] = useState(false)

  const loadSummary = async () => {
    setLoading(true)
    try {
      const [res] = await Promise.all([
        api.get<DashboardSummary>('/dashboard/summary'),
        refreshClusters()
      ])
      setSummary(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadSummary()
  }, [])

  const c = summary?.counts
  const validCerts = Math.max(0, (c?.total_certs ?? 0) - (c?.expiring_certs ?? 0))

  return (
    <div className="space-y-4">
      <SkylinePageHeader
        breadcrumbs={[{ title: '概览' }, { title: '资源总览' }]}
        title="资源总览"
        extra={
          <Button icon={<ReloadOutlined spin={loading} />} onClick={loadSummary}>
            刷新数据
          </Button>
        }
      />

      {/* Skyline Two-Column Resource Quota & Capacity Matrix */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="sky-panel lg:col-span-7">
          <div className="sky-panel-header">
            <span className="sky-panel-title">运行健康与资源水位</span>
            <Link to="/load-balancers" className="text-[12px] text-[#0068ff] hover:underline">
              查看全部实例
            </Link>
          </div>
          <div className="grid grid-cols-1 gap-5 p-4 sm:grid-cols-3">
            <MeterBar
              label="计算节点在线率"
              numerator={c?.online_nodes ?? 0}
              denominator={c?.total_nodes ?? 0}
              subText={`配置漂移节点 ${c?.drift_nodes ?? 0} 台`}
              barColor="#0068ff"
            />
            <MeterBar
              label="后端成员就绪率"
              numerator={c?.ready_servers ?? 0}
              denominator={c?.total_servers ?? 0}
              subText={`排空 ${c?.drained_servers ?? 0} / 维护 ${c?.maint_servers ?? 0}`}
              barColor="#00a854"
            />
            <MeterBar
              label="SSL 证书有效率"
              numerator={validCerts}
              denominator={c?.total_certs ?? 0}
              subText={`30 天内到期 ${c?.expiring_certs ?? 0} 张`}
              barColor={(c?.expiring_certs ?? 0) > 0 ? '#fa8c16' : '#0068ff'}
            />
          </div>
        </div>

        <div className="sky-panel lg:col-span-5">
          <div className="sky-panel-header">
            <span className="sky-panel-title">控制面关键指标</span>
            <Link to="/certificates" className="text-[12px] text-[#0068ff] hover:underline">
              证书中心
            </Link>
          </div>
          <div className="grid grid-cols-2 divide-x divide-y divide-[#eef0f4]">
            <div className="p-3.5">
              <div className="text-[12px] text-[#5c6470]">负载均衡实例</div>
              <div className="mono-num mt-1 text-[20px] font-semibold text-[#1f2329]">
                {c?.total_clusters ?? 0}
              </div>
              <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                HAProxy {c?.haproxy_clusters ?? 0} / Nginx {c?.nginx_clusters ?? 0}
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[12px] text-[#5c6470]">监听规则 / 后端组</div>
              <div className="mono-num mt-1 text-[20px] font-semibold text-[#1f2329]">
                {c?.total_listeners ?? 0}{' '}
                <span className="text-[13px] font-normal text-[#86909c]">
                  / {c?.total_pools ?? 0}
                </span>
              </div>
              <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                关联后端成员 {c?.total_servers ?? 0} 台
              </div>
            </div>
            <div className="p-3.5">
              <div className="text-[12px] text-[#5c6470]">实时并发连接</div>
              <div className="mono-num mt-1 text-[20px] font-semibold text-[#1f2329]">
                {c?.total_active_conns ?? 0}
              </div>
              <div className="mt-0.5 text-[11px] text-[#86909c]">全集群活跃会话汇总</div>
            </div>
            <div className="p-3.5">
              <div className="text-[12px] text-[#5c6470]">异常与漂移告警</div>
              <div
                className="mono-num mt-1 text-[20px] font-semibold"
                style={{
                  color:
                    (c?.drift_nodes ?? 0) + (c?.expiring_certs ?? 0) > 0 ? '#f5222d' : '#1f2329'
                }}
              >
                {(c?.drift_nodes ?? 0) + (c?.expiring_certs ?? 0)}
              </div>
              <div className="mt-0.5 text-[11px] text-[#86909c]">
                漂移 {c?.drift_nodes ?? 0} / 临期证书 {c?.expiring_certs ?? 0}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Cluster Health Table */}
      <div className="sky-panel">
        <div className="sky-panel-header">
          <span className="sky-panel-title">负载均衡实例与 VIP 运行态</span>
          <Link to="/load-balancers" className="text-[12px] text-[#0068ff] hover:underline">
            管理全部实例
          </Link>
        </div>
        <Table<LBClusterItem>
          rowKey="id"
          pagination={false}
          dataSource={clusters}
          columns={[
            {
              title: '实例名称',
              dataIndex: 'name',
              render: (v: string, r) => (
                <Link
                  to={`/load-balancers/${r.id}`}
                  className="font-medium text-[#0068ff] hover:underline"
                >
                  {v}
                </Link>
              )
            },
            {
              title: '引擎 / 环境',
              width: 156,
              render: (_, r) => (
                <Space size={6}>
                  <span className="sky-meta-badge sky-meta-badge-primary">
                    {r.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}
                  </span>
                  <span className="sky-meta-badge">{r.environment}</span>
                </Space>
              )
            },
            {
              title: '虚拟 IP',
              render: (_, r) =>
                r.keepalived_enabled && r.vip_address ? (
                  <span className="mono-num text-[12px]">
                    {r.vip_address}/{r.vip_cidr}
                  </span>
                ) : (
                  <span className="text-[#86909c]">-</span>
                )
            },
            {
              title: 'VIP 持有节点',
              dataIndex: 'vip_holder_node',
              render: (v: string) =>
                v ? (
                  <SkylineStatus status="online" text={<span className="mono-num">{v}</span>} />
                ) : (
                  <span className="text-[#86909c]">-</span>
                )
            },
            {
              title: '计算节点',
              render: (_, r) => (
                <span className="mono-num text-[12px]">
                  {r.online_node_count}/{r.node_count} 在线
                </span>
              )
            },
            {
              title: '配置版本与校验',
              render: (_, r) => (
                <Space size={8}>
                  <span className="mono-num text-[12px]">v{r.config_version}</span>
                  <SkylineStatus status={r.drift_node_count > 0 ? 'drift' : 'clean'} />
                </Space>
              )
            }
          ]}
        />
      </div>

      {/* Bottom Split Tables */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="sky-panel">
          <div className="sky-panel-header">
            <span className="sky-panel-title">近期配置发布事务</span>
          </div>
          <Table
            rowKey="id"
            pagination={false}
            dataSource={summary?.recent_releases || []}
            columns={[
              {
                title: '实例',
                dataIndex: 'cluster_name',
                render: (v: string, r: any) => (
                  <Link
                    to={`/load-balancers/${r.cluster_id}?tab=releases`}
                    className="text-[#0068ff] hover:underline"
                  >
                    {v}
                  </Link>
                )
              },
              {
                title: '版本',
                dataIndex: 'version',
                width: 72,
                render: (v: number) => <span className="mono-num text-[12px]">v{v}</span>
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 112,
                render: (s: string) => <SkylineStatus status={s} />
              },
              { title: '执行人', dataIndex: 'triggered_by', width: 96 }
            ]}
          />
        </div>

        <div className="sky-panel">
          <div className="sky-panel-header">
            <span className="sky-panel-title">最近操作审计</span>
            <Link to="/audits" className="text-[12px] text-[#0068ff] hover:underline">
              查看全部
            </Link>
          </div>
          <Table
            rowKey="id"
            pagination={false}
            dataSource={summary?.recent_audits || []}
            columns={[
              { title: '账号', dataIndex: 'username', width: 96 },
              {
                title: '动作',
                dataIndex: 'action',
                ellipsis: true,
                render: (v: string) => <span className="mono-num text-[12px] text-[#0068ff]">{v}</span>
              },
              {
                title: '对象',
                dataIndex: 'resource',
                ellipsis: true,
                render: (v: string) => <span className="mono-num text-[12px] text-[#5c6470]">{v}</span>
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 82,
                render: (s: string) => <SkylineStatus status={s} />
              }
            ]}
          />
        </div>
      </div>
    </div>
  )
}
