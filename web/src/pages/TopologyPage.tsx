import React, { useEffect, useState } from 'react'
import { ArrowRightOutlined, ReloadOutlined } from '@ant-design/icons'
import { App as AntdApp, Badge, Button, Card, Col, Descriptions, Empty, Row, Space, Tag } from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { LBClusterItem } from '../types'

interface TopologyData {
  cluster: LBClusterItem
  listeners: {
    id: number
    name: string
    protocol: string
    bind_address: string
    bind_port: number
    domains: string
    path_prefix: string
    default_pool_id: number | null
    rate_limit_rps: number
    websocket_enabled: boolean
    enabled: boolean
  }[]
  pools: {
    id: number
    name: string
    protocol: string
    balance_algo: string
    health_check_type: string
    health_check_uri: string
    servers: {
      id: number
      name: string
      address: string
      port: number
      weight: number
      state: 'ready' | 'drain' | 'maint'
      is_backup: boolean
      runtime_status: string
      active_sessions: number
      check_duration_ms: number
      last_check_reason: string
    }[]
  }[]
}

export const TopologyPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite } = useAuth()
  const { activeClusterId } = useCluster()
  const [topo, setTopo] = useState<TopologyData | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyServerId, setBusyServerId] = useState<number | null>(null)

  const loadTopology = async (cid: number) => {
    setLoading(true)
    try {
      const res = await api.get<TopologyData>(`/clusters/${cid}/topology`)
      setTopo(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (activeClusterId !== null) loadTopology(activeClusterId)
  }, [activeClusterId])

  const quickState = async (serverId: number, state: 'ready' | 'drain' | 'maint') => {
    if (activeClusterId === null) return
    setBusyServerId(serverId)
    try {
      await api.post(`/routing/servers/${serverId}/runtime`, { state, apply_live: true })
      message.success('节点状态已更新')
      await loadTopology(activeClusterId)
    } finally {
      setBusyServerId(null)
    }
  }

  if (!topo) {
    return (
      <Card bordered={false}>
        <Empty description="请在顶部选择一个负载均衡实例" />
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      <Card
        size="small"
        bordered={false}
        title={
          <Space>
            <span>{topo.cluster.name}</span>
            <Tag color={topo.cluster.engine === 'haproxy' ? 'blue' : 'green'}>
              {topo.cluster.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}
            </Tag>
            <Tag>{topo.cluster.environment}</Tag>
          </Space>
        }
        extra={
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => activeClusterId && loadTopology(activeClusterId)}
          >
            刷新
          </Button>
        }
      >
        <Descriptions size="small" column={4}>
          <Descriptions.Item label="高可用 VIP">
            <span className="font-mono">
              {topo.cluster.keepalived_enabled && topo.cluster.vip_address
                ? `${topo.cluster.vip_address}/${topo.cluster.vip_cidr}`
                : '未启用'}
            </span>
          </Descriptions.Item>
          <Descriptions.Item label="VRRP 标识">
            {topo.cluster.keepalived_enabled
              ? `VRID ${topo.cluster.vrrp_router_id} / ${topo.cluster.vrrp_interface}`
              : '-'}
          </Descriptions.Item>
          <Descriptions.Item label="实例节点数">{topo.cluster.nodes.length}</Descriptions.Item>
          <Descriptions.Item label="当前版本">v{topo.cluster.config_version}</Descriptions.Item>
        </Descriptions>
      </Card>

      <Row gutter={16}>
        <Col xs={24} lg={7}>
          <Card size="small" bordered={false} title="接入层节点">
            <div className="space-y-2.5">
              {topo.cluster.nodes.map((n) => (
                <div
                  key={n.id}
                  className="rounded border border-[#e5e6eb] bg-[#fafafa] px-3 py-2.5"
                >
                  <div className="flex items-center justify-between">
                    <Space size={6}>
                      <Badge
                        status={
                          n.status === 'online'
                            ? 'success'
                            : n.status === 'offline'
                            ? 'error'
                            : 'default'
                        }
                      />
                      <span className="font-medium text-[#1d2129]">{n.name}</span>
                    </Space>
                    <Space size={4}>
                      <Tag style={{ marginInlineEnd: 0 }}>{n.role}</Tag>
                      {n.vip_holder && (
                        <Tag color="success" style={{ marginInlineEnd: 0 }}>
                          VIP
                        </Tag>
                      )}
                    </Space>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between font-mono text-xs text-[#4e5969]">
                    <span>{n.address}</span>
                    <span>连接 {n.active_conns}</span>
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </Col>

        <Col xs={24} lg={7}>
          <Card size="small" bordered={false} title="监听与转发入口">
            <div className="space-y-2.5">
              {topo.listeners.map((lr) => {
                const targetPool = topo.pools.find((p) => p.id === lr.default_pool_id)
                return (
                  <div key={lr.id} className="rounded border border-[#e5e6eb] px-3 py-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[#1d2129]">{lr.name}</span>
                      <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                        {lr.protocol.toUpperCase()} :{lr.bind_port}
                      </Tag>
                    </div>
                    {lr.domains && (
                      <div className="mt-1 truncate font-mono text-xs text-[#4e5969]">
                        {lr.domains}
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-1.5 text-xs text-[#86909c]">
                      <ArrowRightOutlined className="text-[#1677ff]" />
                      <span>转发至</span>
                      <span className="font-mono font-medium text-[#1d2129]">
                        {targetPool ? targetPool.name : '未关联'}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          </Card>
        </Col>

        <Col xs={24} lg={10}>
          <Card size="small" bordered={false} title="后端服务器组与实时状态">
            <div className="space-y-3">
              {topo.pools.map((pool) => (
                <div key={pool.id} className="rounded border border-[#e5e6eb] bg-[#fafafa] p-3">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-medium text-[#1d2129]">{pool.name}</span>
                    <Space size={4}>
                      <Tag>{pool.protocol.toUpperCase()}</Tag>
                      <Tag>{pool.balance_algo}</Tag>
                    </Space>
                  </div>
                  <div className="space-y-2">
                    {pool.servers.map((s) => (
                      <div
                        key={s.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#e5e6eb] bg-white px-3 py-2"
                      >
                        <div>
                          <Space size={6}>
                            <Badge
                              status={
                                s.state === 'ready'
                                  ? 'success'
                                  : s.state === 'drain'
                                  ? 'warning'
                                  : 'error'
                              }
                            />
                            <span className="font-medium text-[#1d2129]">{s.name}</span>
                            <span className="font-mono text-xs text-[#4e5969]">
                              {s.address}:{s.port}
                            </span>
                          </Space>
                          <div className="mt-0.5 font-mono text-[11px] text-[#86909c]">
                            权重 {s.weight} · 会话 {s.active_sessions}
                          </div>
                        </div>
                        {canWrite && (
                          <Space size={4}>
                            <Button
                              size="small"
                              disabled={busyServerId === s.id || s.state === 'ready'}
                              onClick={() => quickState(s.id, 'ready')}
                            >
                              上线
                            </Button>
                            <Button
                              size="small"
                              disabled={busyServerId === s.id || s.state === 'drain'}
                              onClick={() => quickState(s.id, 'drain')}
                            >
                              排空
                            </Button>
                            <Button
                              size="small"
                              danger
                              disabled={busyServerId === s.id || s.state === 'maint'}
                              onClick={() => quickState(s.id, 'maint')}
                            >
                              摘流
                            </Button>
                          </Space>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </Col>
      </Row>
    </div>
  )
}
