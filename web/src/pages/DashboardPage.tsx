import React, { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Card, Col, Row, Statistic, Table, Tag } from 'antd'
import { api } from '../api/client'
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

export const DashboardPage: React.FC = () => {
  const { clusters } = useCluster()
  const [summary, setSummary] = useState<DashboardSummary | null>(null)

  useEffect(() => {
    api.get<DashboardSummary>('/dashboard/summary').then((r) => setSummary(r.data))
  }, [])

  const c = summary?.counts

  return (
    <div className="space-y-4">
      <Row gutter={16}>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" bordered={false}>
            <Statistic
              title="负载均衡实例"
              value={c?.total_clusters ?? 0}
              suffix={
                <span className="text-xs text-[#86909c]">
                  HAProxy {c?.haproxy_clusters ?? 0} / Nginx {c?.nginx_clusters ?? 0}
                </span>
              }
            />
            <div className="mt-2 border-t border-[#f2f3f5] pt-2 text-xs text-[#4e5969]">
              节点在线 {c?.online_nodes ?? 0}/{c?.total_nodes ?? 0} · 配置漂移 {c?.drift_nodes ?? 0}
            </div>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" bordered={false}>
            <Statistic
              title="后端就绪节点"
              value={c?.ready_servers ?? 0}
              valueStyle={{ color: '#00b42a' }}
              suffix={<span className="text-xs text-[#86909c]">/ {c?.total_servers ?? 0}</span>}
            />
            <div className="mt-2 border-t border-[#f2f3f5] pt-2 text-xs text-[#4e5969]">
              排空中 {c?.drained_servers ?? 0} · 维护摘流 {c?.maint_servers ?? 0}
            </div>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" bordered={false}>
            <Statistic
              title="监听与服务组"
              value={c?.total_listeners ?? 0}
              suffix={<span className="text-xs text-[#86909c]">监听 / {c?.total_pools ?? 0} 后端组</span>}
            />
            <div className="mt-2 border-t border-[#f2f3f5] pt-2 text-xs text-[#4e5969]">
              当前并发连接 {c?.total_active_conns ?? 0}
            </div>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" bordered={false}>
            <Statistic
              title="托管证书"
              value={c?.total_certs ?? 0}
              suffix={<span className="text-xs text-[#86909c]">张</span>}
            />
            <div className="mt-2 border-t border-[#f2f3f5] pt-2 text-xs text-[#4e5969]">
              30 天内到期{' '}
              <span className={c && c.expiring_certs > 0 ? 'font-medium text-[#f53f3f]' : ''}>
                {c?.expiring_certs ?? 0}
              </span>{' '}
              张
            </div>
          </Card>
        </Col>
      </Row>

      <Card
        size="small"
        bordered={false}
        title="实例集群与 VIP 状态"
        extra={<Link to="/clusters">管理实例</Link>}
      >
        <Table<LBClusterItem>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={clusters}
          columns={[
            {
              title: '实例名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-medium text-[#1d2129]">{v}</span>
            },
            {
              title: '引擎',
              dataIndex: 'engine',
              render: (v: string) => (
                <Tag color={v === 'haproxy' ? 'blue' : 'green'}>
                  {v === 'haproxy' ? 'HAProxy' : 'Nginx'}
                </Tag>
              )
            },
            {
              title: '环境',
              dataIndex: 'environment',
              render: (v: string) => <Tag>{v}</Tag>
            },
            {
              title: '虚拟 IP',
              render: (_, r) =>
                r.keepalived_enabled && r.vip_address ? (
                  <span className="font-mono text-xs">
                    {r.vip_address}/{r.vip_cidr}
                  </span>
                ) : (
                  '-'
                )
            },
            {
              title: '主用 VIP 节点',
              dataIndex: 'vip_holder_node',
              render: (v: string) =>
                v ? <Badge status="success" text={<span className="font-mono text-xs">{v}</span>} /> : '-'
            },
            {
              title: '节点状态',
              render: (_, r) => (
                <span className="font-mono text-xs">
                  {r.online_node_count}/{r.node_count} 在线
                </span>
              )
            },
            {
              title: '配置版本',
              dataIndex: 'config_version',
              render: (v: number) => <span className="font-mono text-xs">v{v}</span>
            }
          ]}
        />
      </Card>

      <Row gutter={16}>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            bordered={false}
            title="近期变更发布"
            extra={<Link to="/releases">发布中心</Link>}
          >
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={summary?.recent_releases || []}
              columns={[
                { title: '实例', dataIndex: 'cluster_name' },
                {
                  title: '版本',
                  dataIndex: 'version',
                  render: (v: number) => <span className="font-mono text-xs">v{v}</span>
                },
                {
                  title: '状态',
                  dataIndex: 'status',
                  render: (s: string) => (
                    <Badge
                      status={
                        s === 'published' || s === 'rolled_back'
                          ? 'success'
                          : s === 'failed'
                          ? 'error'
                          : 'processing'
                      }
                      text={s}
                    />
                  )
                },
                { title: '执行人', dataIndex: 'triggered_by' }
              ]}
            />
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card
            size="small"
            bordered={false}
            title="最近操作记录"
            extra={<Link to="/audits">查看审计</Link>}
          >
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={summary?.recent_audits || []}
              columns={[
                { title: '账号', dataIndex: 'username' },
                {
                  title: '动作',
                  dataIndex: 'action',
                  ellipsis: true,
                  render: (v: string) => (
                    <span className="whitespace-nowrap font-mono text-xs text-[#1677ff]">{v}</span>
                  )
                },
                {
                  title: '对象',
                  dataIndex: 'resource',
                  ellipsis: true,
                  render: (v: string) => <span className="font-mono text-xs">{v || '-'}</span>
                },
                {
                  title: '结果',
                  dataIndex: 'status',
                  render: (s: string) => (
                    <Badge status={s === 'success' ? 'success' : 'error'} text={s} />
                  )
                }
              ]}
            />
          </Card>
        </Col>
      </Row>
    </div>
  )
}
