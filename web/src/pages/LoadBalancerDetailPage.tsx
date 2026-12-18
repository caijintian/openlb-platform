import React, { useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  ArrowLeftOutlined,
  CloudDownloadOutlined,
  DownOutlined,
  RadarChartOutlined,
  ReloadOutlined
} from '@ant-design/icons'
import { App as AntdApp, Button, Dropdown, Empty, Space, Spin, Tabs } from 'antd'
import { api } from '../api/client'
import { InlineDotStatus, SoftTag } from '../components/skyline/CloudBadges'
import { TopologyGraph, type TopologyPayload } from '../components/skyline/TopologyGraph'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import { ListenersTab } from './lb-detail/ListenersTab'
import { NodesTab } from './lb-detail/NodesTab'
import { PoolsTab } from './lb-detail/PoolsTab'

const VALID_TABS = new Set(['listeners', 'pools', 'nodes', 'topology'])

export const LoadBalancerDetailPage: React.FC = () => {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const { allClusters, refreshClusters } = useCluster()

  const clusterId = Number(id)
  const cluster = allClusters.find((c) => c.id === clusterId) || null
  const rawTab = searchParams.get('tab') || 'listeners'
  const activeTab = VALID_TABS.has(rawTab) ? rawTab : 'listeners'

  const canManageNode = hasPerm('node:manage')
  const canWriteListener = hasPerm('listener:write')
  const canDeleteListener = hasPerm('listener:delete')
  const canManagePool = hasPerm('pool:manage')
  const canManageMember = hasPerm('pool:member')
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageCert = hasPerm('cert:manage')

  const [probing, setProbing] = useState(false)
  const [syncingRemote, setSyncingRemote] = useState(false)
  const [syncTick, setSyncTick] = useState(0)
  const [topo, setTopo] = useState<TopologyPayload | null>(null)
  const [topoLoading, setTopoLoading] = useState(false)

  const loadTopology = async () => {
    if (!clusterId) return
    setTopoLoading(true)
    try {
      const res = await api.get<TopologyPayload>(`/clusters/${clusterId}/topology`)
      setTopo(res.data)
    } finally {
      setTopoLoading(false)
    }
  }

  useEffect(() => {
    if (activeTab === 'topology' && clusterId) {
      loadTopology()
    }
  }, [activeTab, clusterId])

  const handleProbe = async () => {
    if (!clusterId) return
    setProbing(true)
    try {
      await api.post(`/clusters/${clusterId}/probe`)
      message.success('节点巡检与 VIP 自动检测完成')
      await refreshClusters()
      setSyncTick((t) => t + 1)
      if (activeTab === 'topology') await loadTopology()
    } finally {
      setProbing(false)
    }
  }

  const handleSyncRemote = async () => {
    if (!clusterId) return
    setSyncingRemote(true)
    try {
      const res = await api.post<{
        synced_from: string
        vip_address: string
        created_pools: number
        created_servers: number
        created_listeners: number
      }>(`/clusters/${clusterId}/sync-remote`)
      const d = res.data
      message.success(
        `已从节点 ${d.synced_from} 同步：VIP ${d.vip_address || '未配置'}，新增监听 ${d.created_listeners} 个、服务器组 ${d.created_pools} 个`
      )
      await refreshClusters()
      setSyncTick((t) => t + 1)
      if (activeTab === 'topology') await loadTopology()
    } finally {
      setSyncingRemote(false)
    }
  }

  const handleTopoRuntimeControl = async (
    serverId: number,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    await api.post(`/routing/servers/${serverId}/runtime`, { ...patch, apply_live: true })
    message.success('后端成员实时流量指令已下发')
    await loadTopology()
  }

  if (!cluster) {
    return (
      <div className="sky-panel py-16">
        <Empty description="未找到指定的负载均衡实例或当前账号无权访问" />
      </div>
    )
  }

  const totalConns = cluster.nodes.reduce((sum, n) => sum + (n.active_conns || 0), 0)
  const totalMbps = cluster.nodes.reduce(
    (sum, n) => sum + (n.in_mbps || 0) + (n.out_mbps || 0),
    0
  )

  return (
    <div className="space-y-3.5">
      {/* Aliyun SLB Clean Instance Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            size="small"
            className="sky-btn-outline"
            icon={<ArrowLeftOutlined />}
            onClick={() => navigate('/load-balancers')}
          >
            返回列表
          </Button>
          {allClusters.length > 1 ? (
            <Dropdown
              trigger={['click']}
              menu={{
                selectedKeys: [String(cluster.id)],
                items: allClusters.map((c) => ({
                  key: String(c.id),
                  label: (
                    <div className="flex items-center justify-between gap-4">
                      <span className="font-medium text-[#1d2129]">{c.name}</span>
                      <span className="mono-num text-[11px] text-[#86909c]">
                        {c.vip_address || c.engine.toUpperCase()}
                      </span>
                    </div>
                  ),
                  onClick: () => navigate(`/load-balancers/${c.id}?tab=${activeTab}`)
                }))
              }}
            >
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] border border-transparent bg-transparent px-1.5 py-0.5 text-[17px] font-semibold text-[#1d2129] transition-colors hover:border-[#dce3ee] hover:bg-white"
              >
                <span>{cluster.name}</span>
                <DownOutlined style={{ fontSize: 11, color: '#86909c' }} />
              </button>
            </Dropdown>
          ) : (
            <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">{cluster.name}</h1>
          )}
          <SoftTag
            tone={cluster.engine === 'nginx' ? 'green' : 'blue'}
            className="mono-num"
          >
            {cluster.detected_engine_version || (cluster.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
          </SoftTag>
          {cluster.environment && <SoftTag tone="slate">{cluster.environment}</SoftTag>}
          <InlineDotStatus
            active={cluster.node_count > 0 && cluster.online_node_count === cluster.node_count}
            activeText="运行中"
            inactiveText={cluster.node_count === 0 ? '待接入节点' : '部分节点离线'}
          />
        </div>

        {canManageNode && (
          <Space size={8} wrap>
            {cluster.node_count > 0 && (
              <Button
                className="sky-btn-outline"
                icon={<CloudDownloadOutlined />}
                loading={syncingRemote}
                onClick={handleSyncRemote}
              >
                同步节点存量配置
              </Button>
            )}
            <Button
              className="sky-btn-outline"
              icon={<RadarChartOutlined />}
              loading={probing}
              onClick={handleProbe}
            >
              节点巡检
            </Button>
          </Space>
        )}
      </div>

      {/* Structured 4-Column Key-Value Summary Card */}
      <div className="sky-panel grid grid-cols-2 gap-x-6 gap-y-3 px-5 py-3.5 md:grid-cols-4">
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-[#86909c]">服务地址 (VIP)</span>
          <span className="flex flex-wrap items-center gap-1.5 mono-num text-[13px] font-semibold text-[#1d2129]">
            {cluster.keepalived_enabled && cluster.vip_address ? (
              <>
                <span>
                  {cluster.vip_address}/{cluster.vip_cidr}
                </span>
                {cluster.vrrp_interface && cluster.vrrp_interface !== 'eth0' && (
                  <SoftTag tone="slate" className="mono-num">
                    {cluster.vrrp_interface}
                  </SoftTag>
                )}
              </>
            ) : cluster.nodes.length > 0 ? (
              <>
                <span>{cluster.nodes[0].address}</span>
                <SoftTag tone="slate">直连模式</SoftTag>
              </>
            ) : (
              <span className="font-normal text-[#86909c]">接入节点后自动识别</span>
            )}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-[#86909c]">当前 VIP 承载节点</span>
          <span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-[#1d2129]">
            {cluster.keepalived_enabled && cluster.vip_address ? (
              cluster.vip_holder_node ? (
                <>
                  <span className="inline-block h-[7px] w-[7px] rounded-full bg-[#00b42a]" />
                  <span className="mono-num">
                    {cluster.vip_holder_node} (VRID {cluster.vrrp_router_id})
                  </span>
                  {cluster.vip_failover_active && (
                    <span className="inline-flex h-[18px] items-center rounded-[2px] border border-[#ffcf8b] bg-[#fff7e8] px-1.5 text-[11px] font-medium text-[#d46b08]">
                      备机接管中
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="inline-block h-[7px] w-[7px] rounded-full bg-[#ff7d00]" />
                  <span className="text-[#d46b08]">VIP 未挂载</span>
                </>
              )
            ) : (
              <span className="text-[#86909c]">独立节点（无 VIP）</span>
            )}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-[#86909c]">计算节点在线</span>
          <span className="mono-num text-[13px] font-medium text-[#1d2129]">
            {cluster.online_node_count} / {cluster.node_count} 节点在线
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-[#86909c]">实时吞吐 / 活跃连接</span>
          <span className="mono-num text-[13px] text-[#1d2129]">
            <strong className="text-[#0064c8]">{totalMbps.toFixed(1)} Mbps</strong>
            <span className="text-[#86909c]"> · </span>
            <strong>{totalConns}</strong> 连接
          </span>
        </div>
      </div>

      {/* Four Clean Cloud-Style Tabs (Zero Raw Config / Snapshot Rollback) */}
      <div className="sky-panel">
        <Tabs
          className="skyline-detail-tabs"
          activeKey={activeTab}
          onChange={(k) => setSearchParams({ tab: k })}
          items={[
            {
              key: 'listeners',
              label: `监听管理 (${cluster.listener_count})`,
              children: (
                <ListenersTab
                  clusterId={cluster.id}
                  canWrite={canWriteListener}
                  canDelete={canDeleteListener}
                  canManageCert={canManageCert}
                  canManageNode={canManageNode}
                  hasNodes={cluster.node_count > 0}
                  defaultBindAddress={
                    cluster.keepalived_enabled && cluster.vip_address
                      ? cluster.vip_address
                      : '0.0.0.0'
                  }
                  syncTick={syncTick}
                  onSyncRemote={handleSyncRemote}
                  syncingRemote={syncingRemote}
                  onChanged={refreshClusters}
                />
              )
            },
            {
              key: 'pools',
              label: `后端服务器组 (${cluster.pool_count})`,
              children: (
                <PoolsTab
                  clusterId={cluster.id}
                  canManagePool={canManagePool}
                  canManageMember={canManageMember}
                  canControlTraffic={canControlTraffic}
                  canManageNode={canManageNode}
                  hasNodes={cluster.node_count > 0}
                  syncTick={syncTick}
                  onSyncRemote={handleSyncRemote}
                  syncingRemote={syncingRemote}
                  onChanged={refreshClusters}
                />
              )
            },
            {
              key: 'nodes',
              label: `节点管理 (${cluster.online_node_count}/${cluster.node_count})`,
              children: (
                <NodesTab
                  cluster={cluster}
                  canManageNode={canManageNode}
                  onChanged={refreshClusters}
                  onProbe={handleProbe}
                  probing={probing}
                />
              )
            },
            {
              key: 'topology',
              label: '流量链路拓扑',
              children: (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="text-[12px] text-[#5f708a]">
                      悬停监听器或服务器组可高亮完整转发路径；点击后端成员可实时排空或调整权重
                    </div>
                    <Button
                      size="small"
                      className="sky-btn-outline"
                      icon={<ReloadOutlined spin={topoLoading} />}
                      onClick={loadTopology}
                    >
                      刷新拓扑
                    </Button>
                  </div>
                  {topoLoading && !topo ? (
                    <div className="flex justify-center py-12">
                      <Spin />
                    </div>
                  ) : topo ? (
                    <TopologyGraph
                      data={topo}
                      canWrite={canControlTraffic}
                      onRuntimeControl={handleTopoRuntimeControl}
                    />
                  ) : (
                    <Empty description="暂无拓扑数据" />
                  )}
                </div>
              )
            }
          ]}
        />
      </div>
    </div>
  )
}
