import React, { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { CloudDownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Drawer, Input, Popconfirm, Space, Table } from 'antd'
import { api } from '../api/client'
import {
  ProtocolTag,
  SoftTag,
  getPoolHealthStats
} from '../components/skyline/CloudBadges'
import { BackendHealthBadge, WeightStepper } from '../components/skyline/WeightStepper'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { BackendServerItem, UpstreamPoolItem } from '../types'

const ALGO_LABELS: Record<string, string> = {
  roundrobin: '加权轮询',
  leastconn: '最少连接',
  source: '源 IP 哈希',
  uri: 'URI 哈希'
}

export const PoolsPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageNode = hasPerm('node:manage')

  const { clusters, allClusters, refreshClusters } = useCluster()
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [loading, setLoading] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)
  const [drawerPoolId, setDrawerPoolId] = useState<number | null>(null)

  const [clusterTab, setClusterTab] = useState<'all' | number>('all')
  const [protoTab, setProtoTab] = useState<'all' | 'http' | 'tcp'>('all')
  const [onlyAbnormal, setOnlyAbnormal] = useState(false)
  const [keyword, setKeyword] = useState('')

  const handleSyncAllClusters = async () => {
    const withNodes = allClusters.filter((c) => c.node_count > 0)
    if (withNodes.length === 0) {
      message.warning('暂无已接入节点的实例可同步')
      return
    }
    setSyncingAll(true)
    try {
      await Promise.all(withNodes.map((c) => api.post(`/clusters/${c.id}/sync-remote`)))
      message.success('已完成全部实例节点存量服务器组同步')
      await Promise.all([loadPools(), refreshClusters()])
    } finally {
      setSyncingAll(false)
    }
  }

  const loadPools = async () => {
    setLoading(true)
    try {
      const res = await api.get<UpstreamPoolItem[]>('/routing/pools')
      setPools(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadPools()
  }, [])

  const allowedClusterIds = useMemo(() => new Set(clusters.map((c) => c.id)), [clusters])
  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )

  const scopedPools = useMemo(
    () => pools.filter((p) => allowedClusterIds.has(p.cluster_id)),
    [pools, allowedClusterIds]
  )

  const stats = useMemo(() => {
    const total = scopedPools.length
    const httpCount = scopedPools.filter((p) => p.protocol === 'http').length
    const tcpCount = total - httpCount
    let healthyMembers = 0
    let totalMembers = 0
    let drainCount = 0
    let maintCount = 0
    let abnormalPools = 0
    let httpCheck = 0
    let tcpCheck = 0

    scopedPools.forEach((p) => {
      const h = getPoolHealthStats(p)
      healthyMembers += h.healthy
      totalMembers += h.total
      drainCount += h.drain
      maintCount += h.maint
      if (h.total > 0 && h.healthy < h.total) abnormalPools += 1
      if (p.health_check_type === 'http') httpCheck += 1
      else if (p.health_check_type === 'tcp') tcpCheck += 1
    })

    return {
      total,
      httpCount,
      tcpCount,
      healthyMembers,
      totalMembers,
      healthPct: totalMembers > 0 ? Math.round((healthyMembers / totalMembers) * 100) : 100,
      drainCount,
      maintCount,
      abnormalPools,
      normalPools: total - abnormalPools,
      httpCheck,
      tcpCheck
    }
  }, [scopedPools])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return scopedPools.filter((p) => {
      if (clusterTab !== 'all' && p.cluster_id !== clusterTab) return false
      if (protoTab !== 'all' && p.protocol !== protoTab) return false
      if (onlyAbnormal) {
        const h = getPoolHealthStats(p)
        if (!(h.total > 0 && h.healthy < h.total)) return false
      }
      if (!kw) return true
      const cl = clusterMap[p.cluster_id]
      return (
        p.name.toLowerCase().includes(kw) ||
        (cl?.name || '').toLowerCase().includes(kw) ||
        p.servers.some((s) => `${s.address}:${s.port}`.toLowerCase().includes(kw))
      )
    })
  }, [scopedPools, clusterTab, protoTab, onlyAbnormal, keyword, clusterMap])

  const activePool = pools.find((p) => p.id === drawerPoolId) || null

  const runRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    message.success(`已向 ${srv.name} 下发实时调控指令`)
    await loadPools()
  }

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">后端服务器组</h1>
          <SoftTag tone="blue">共 {stats.total} 个组</SoftTag>
        </div>
        {canManageNode && allClusters.some((c) => c.node_count > 0) && (
          <Button
            className="sky-btn-outline"
            icon={<CloudDownloadOutlined />}
            loading={syncingAll}
            onClick={handleSyncAllClusters}
          >
            同步节点存量服务器组
          </Button>
        )}
      </div>

      {/* Scheme A: 4 Clean KPI Cards */}
      <div className="alb-kpi-grid">
        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>服务器组总数</span>
            <SoftTag tone="blue">{clusters.length} 个实例</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.total}
            <span className="text-[12px] font-normal text-[#86909c]">个后端组</span>
          </div>
          <div className="alb-kpi-sub">
            <span>
              HTTP <strong className="mono-num text-[#1d2129]">{stats.httpCount}</strong>
            </span>
            <span>
              TCP <strong className="mono-num text-[#1d2129]">{stats.tcpCount}</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>后端成员健康度</span>
            <SoftTag tone={stats.abnormalPools > 0 ? 'amber' : 'green'}>
              健康率 {stats.healthPct}%
            </SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.healthyMembers}
            <span className="text-[12px] font-normal text-[#86909c]">
              / {stats.totalMembers} 成员健康
            </span>
          </div>
          <div className="alb-kpi-sub">
            <span className={stats.abnormalPools > 0 ? 'text-[#cb2634]' : ''}>
              异常组 <strong className="mono-num">{stats.abnormalPools}</strong>
            </span>
            <span>
              正常组 <strong className="mono-num text-[#1d2129]">{stats.normalPools}</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>实时流量调度状态</span>
            <SoftTag tone="slate">免重启热生效</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.drainCount + stats.maintCount}
            <span className="text-[12px] font-normal text-[#86909c]">台非满载成员</span>
          </div>
          <div className="alb-kpi-sub">
            <span>
              平滑排空 <strong className="mono-num text-[#d46b08]">{stats.drainCount}</strong>
            </span>
            <span>
              摘流维护 <strong className="mono-num text-[#cb2634]">{stats.maintCount}</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>健康检查覆盖</span>
            <SoftTag tone="green">主动探测</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.httpCheck + stats.tcpCheck}
            <span className="text-[12px] font-normal text-[#86909c]">/ {stats.total} 组已启用</span>
          </div>
          <div className="alb-kpi-sub">
            <span>
              HTTP 探活 <strong className="mono-num text-[#1d2129]">{stats.httpCheck}</strong>
            </span>
            <span>
              TCP 探活 <strong className="mono-num text-[#1d2129]">{stats.tcpCheck}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* Main Panel */}
      <div className="sky-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f6] px-4 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${clusterTab === 'all' ? 'active' : ''}`}
                onClick={() => setClusterTab('all')}
              >
                全部实例 ({stats.total})
              </button>
              {clusters.map((cl) => {
                const cnt = scopedPools.filter((p) => p.cluster_id === cl.id).length
                return (
                  <button
                    key={cl.id}
                    type="button"
                    className={`alb-seg-btn ${clusterTab === cl.id ? 'active' : ''}`}
                    onClick={() => setClusterTab(cl.id)}
                  >
                    {cl.name} ({cnt})
                  </button>
                )
              })}
            </div>

            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'all' ? 'active' : ''}`}
                onClick={() => setProtoTab('all')}
              >
                全部协议
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'http' ? 'active' : ''}`}
                onClick={() => setProtoTab('http')}
              >
                HTTP ({stats.httpCount})
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'tcp' ? 'active' : ''}`}
                onClick={() => setProtoTab('tcp')}
              >
                TCP ({stats.tcpCount})
              </button>
            </div>

            {stats.abnormalPools > 0 && (
              <button
                type="button"
                onClick={() => setOnlyAbnormal((v) => !v)}
                className={`cursor-pointer rounded-[4px] border px-2.5 py-1 text-[12px] transition-colors ${
                  onlyAbnormal
                    ? 'border-[#ffccc7] bg-[#fff2f0] font-medium text-[#cb2634]'
                    : 'border-[#e5e8ef] bg-white text-[#4e5969] hover:border-[#d0d7e2]'
                }`}
              >
                仅看异常组 ({stats.abnormalPools})
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Input
              size="middle"
              style={{ width: 200 }}
              prefix={<SearchOutlined style={{ color: '#86909c' }} />}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              allowClear
            />
            <Button
              size="middle"
              icon={<ReloadOutlined spin={loading} />}
              onClick={loadPools}
              title="刷新"
            />
          </div>
        </div>

        <Table<UpstreamPoolItem>
          rowKey="id"
          loading={loading}
          scroll={{ x: 'max-content' }}
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            {
              title: '后端服务器组',
              dataIndex: 'name',
              ellipsis: true,
              render: (v: string, r) => (
                <button
                  type="button"
                  onClick={() => setDrawerPoolId(r.id)}
                  className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-[#0064c8] hover:underline"
                >
                  {v}
                </button>
              )
            },
            {
              title: '所属实例',
              dataIndex: 'cluster_id',
              width: 102,
              render: (cid: number) => {
                const cl = clusterMap[cid]
                if (!cl) return <span className="text-[#86909c]">-</span>
                return (
                  <div className="leading-tight whitespace-nowrap">
                    <Link
                      to={`/load-balancers/${cid}?tab=pools`}
                      className="font-medium text-[#1d2129] hover:text-[#0064c8]"
                    >
                      {cl.name}
                    </Link>
                    <div className="mt-0.5 text-[10.5px] text-[#86909c]">
                      {cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}
                    </div>
                  </div>
                )
              }
            },
            {
              title: '协议与算法',
              width: 146,
              render: (_, r) => (
                <div className="flex items-center gap-1.5 whitespace-nowrap">
                  <ProtocolTag protocol={r.protocol} />
                  <span className="text-[12px] text-[#4e5969]">
                    {ALGO_LABELS[r.balance_algo] || r.balance_algo}
                  </span>
                </div>
              )
            },
            {
              title: '健康探活',
              width: 140,
              ellipsis: true,
              render: (_, r) =>
                r.health_check_type === 'none' ? (
                  <span className="text-[12px] text-[#86909c]">已关闭</span>
                ) : (
                  <span className="mono-num text-[12px] text-[#4e5969]">
                    {r.health_check_type.toUpperCase()}
                    {r.health_check_type === 'http' ? ` ${r.health_check_uri || '/'}` : ' 端口探活'}
                  </span>
                )
            },
            {
              title: '成员健康分布',
              width: 188,
              render: (_, r) => {
                const h = getPoolHealthStats(r)
                const pct = h.total > 0 ? Math.round((h.healthy / h.total) * 100) : 0
                const fillClass = pct === 100 ? '' : pct > 0 ? 'warn' : 'err'
                const txtCls =
                  h.total === 0
                    ? 'text-[#86909c]'
                    : h.healthy === h.total
                    ? 'text-[#009a29]'
                    : h.healthy > 0
                    ? 'text-[#d46b08]'
                    : 'text-[#cb2634]'
                return (
                  <div className="flex items-center gap-1.5 whitespace-nowrap">
                    <span className="cloud-health-track">
                      <span
                        className={`cloud-health-fill ${fillClass}`}
                        style={{ display: 'block', width: `${pct}%` }}
                      />
                    </span>
                    <span className={`mono-num text-[12px] font-semibold ${txtCls}`}>
                      {h.healthy}/{h.total}
                    </span>
                    {h.drain > 0 && <SoftTag tone="amber">排空 {h.drain}</SoftTag>}
                    {h.maint > 0 && <SoftTag tone="red">摘流 {h.maint}</SoftTag>}
                  </div>
                )
              }
            },
            {
              title: '操作',
              width: 136,
              align: 'right',
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => setDrawerPoolId(r.id)}
                  >
                    {canControlTraffic ? '流量调度' : '查看成员'}
                  </Button>
                  <span className="ali-sep">|</span>
                  <Link
                    to={`/load-balancers/${r.cluster_id}?tab=pools`}
                    className="text-[12px] text-[#4e5969] hover:text-[#0064c8]"
                  >
                    实例详情
                  </Link>
                </div>
              )
            }
          ]}
        />
      </div>

      <Drawer
        title={activePool ? `后端成员实时调控：${activePool.name}` : '后端成员调控'}
        width={780}
        open={activePool !== null}
        onClose={() => setDrawerPoolId(null)}
      >
        {activePool && (
          <Table<BackendServerItem>
            rowKey="id"
            pagination={false}
            dataSource={activePool.servers}
            columns={[
              {
                title: '成员',
                dataIndex: 'name',
                render: (v: string, r) => (
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-[#1d2129]">{v}</span>
                    {r.is_backup && <SoftTag tone="amber">热备</SoftTag>}
                  </div>
                )
              },
              {
                title: '业务地址',
                render: (_, r) => (
                  <span className="mono-num text-[12px] text-[#4e5969]">
                    {r.address}:{r.port}
                  </span>
                )
              },
              {
                title: '健康与调度状态',
                render: (_, r) => <BackendHealthBadge server={r} />
              },
              {
                title: '权重',
                width: 130,
                render: (_, r) =>
                  canControlTraffic ? (
                    <WeightStepper
                      value={r.weight}
                      onCommit={(next) => runRuntime(r, { weight: next })}
                    />
                  ) : (
                    <span className="mono-num">{r.weight}</span>
                  )
              },
              ...(canControlTraffic
                ? [
                    {
                      title: '状态控制',
                      align: 'right' as const,
                      render: (_: any, r: BackendServerItem) => (
                        <Space size={6}>
                          <Button
                            size="small"
                            disabled={r.state === 'ready'}
                            onClick={() => runRuntime(r, { state: 'ready' })}
                          >
                            上线
                          </Button>
                          <Popconfirm
                            title="确认切换该成员进入平滑排空？"
                            onConfirm={() => runRuntime(r, { state: 'drain' })}
                          >
                            <Button size="small" disabled={r.state === 'drain'}>
                              排空
                            </Button>
                          </Popconfirm>
                          <Popconfirm
                            title="确认将该成员摘流维护？"
                            onConfirm={() => runRuntime(r, { state: 'maint' })}
                          >
                            <Button size="small" danger disabled={r.state === 'maint'}>
                              摘流
                            </Button>
                          </Popconfirm>
                        </Space>
                      )
                    }
                  ]
                : [])
            ]}
          />
        )}
      </Drawer>
    </div>
  )
}
