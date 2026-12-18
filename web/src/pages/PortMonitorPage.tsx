import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { PlusOutlined, RadarChartOutlined, ReloadOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Select, Spin, Table } from 'antd'
import { api } from '../api/client'
import { ProtocolTag, SoftTag } from '../components/skyline/CloudBadges'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import {
  DualAreaBandwidthChart,
  QpsAreaChart,
  SparklineSvg
} from '../components/skyline/TrafficCharts'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { LBClusterItem, PortMetricItem, PortMetricsResponse } from '../types'

type TimeRange = '15m' | '1h' | '6h' | '24h'

interface DashboardCounts {
  total_clusters: number
  total_nodes: number
  online_nodes: number
  total_pools: number
  total_servers: number
  ready_servers: number
  total_listeners: number
  expiring_certs: number
}

export const PortMonitorPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { hasPerm, hasAnyPerm } = useAuth()
  const { clusters, allClusters, refreshClusters } = useCluster()

  const canCreateLB = hasPerm('lb:create')
  const canCollect = hasAnyPerm('node:manage', 'lb:create')

  const initialClusterId = searchParams.get('cluster_id')
  const [timeRange, setTimeRange] = useState<TimeRange>('1h')
  const [chartMetric, setChartMetric] = useState<'bw' | 'conns' | 'qps'>('bw')
  const [selectedPortKey, setSelectedPortKey] = useState<string>('all')
  const [engineFilter, setEngineFilter] = useState<'all' | 'haproxy' | 'nginx'>('all')
  const [data, setData] = useState<PortMetricsResponse | null>(null)
  const [counts, setCounts] = useState<DashboardCounts | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [collecting, setCollecting] = useState<boolean>(false)

  const fetchMetrics = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const params: Record<string, string> = { range: timeRange }
        if (initialClusterId) params.cluster_id = initialClusterId
        const [mRes, sRes] = await Promise.all([
          api.get<PortMetricsResponse>('/metrics/ports', { params }),
          api.get<{ counts: DashboardCounts }>('/dashboard/summary').catch(() => null)
        ])
        setData(mRes.data)
        if (sRes?.data?.counts) setCounts(sRes.data.counts)
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [timeRange, initialClusterId]
  )

  useEffect(() => {
    fetchMetrics(false)
    const timer = window.setInterval(() => {
      fetchMetrics(true)
    }, 15000)
    return () => window.clearInterval(timer)
  }, [fetchMetrics])

  const handleCollectNow = async () => {
    setCollecting(true)
    try {
      const res = await api.post<{ probed_nodes: number }>('/metrics/ports/collect')
      message.success(`已完成 ${res.data.probed_nodes} 台节点实时巡检与流量采样`)
      await Promise.all([fetchMetrics(true), refreshClusters()])
    } finally {
      setCollecting(false)
    }
  }

  const ports = data?.ports || []

  const activeView = useMemo(() => {
    if (selectedPortKey !== 'all') {
      const found = ports.find((p) => p.key === selectedPortKey)
      if (found) {
        return {
          title: `${found.listener_name} (${found.endpoint})`,
          inMbps: found.in_mbps,
          outMbps: found.out_mbps,
          qps: found.qps,
          conns: found.active_conns,
          inSeries: found.in_series,
          outSeries: found.out_series,
          qpsSeries: found.qps_series,
          connsSeries: found.conns_series || [0, 0],
          members: found.members
        }
      }
    }
    return {
      title: '全部监听端口聚合',
      inMbps: data?.summary.in_mbps ?? 0,
      outMbps: data?.summary.out_mbps ?? 0,
      qps: data?.summary.qps ?? 0,
      conns: data?.summary.active_conns ?? 0,
      inSeries: data?.summary.in_series || [0, 0],
      outSeries: data?.summary.out_series || [0, 0],
      qpsSeries: data?.summary.qps_series || [0, 0],
      connsSeries: data?.summary.conns_series || [0, 0],
      members: ports[0]?.members || []
    }
  }, [data, ports, selectedPortKey])

  const rankedPorts = useMemo(() => {
    return [...ports]
      .sort((a, b) => b.in_mbps + b.out_mbps + b.active_conns * 0.5 - (a.in_mbps + a.out_mbps + a.active_conns * 0.5))
      .slice(0, 5)
  }, [ports])

  const maxRankScore = useMemo(() => {
    const vals = rankedPorts.map((p) => Math.max(p.in_mbps + p.out_mbps, p.active_conns * 0.25))
    return Math.max(...vals, 1)
  }, [rankedPorts])

  const scopedClusters = useMemo(() => {
    const base = initialClusterId
      ? allClusters.filter((c) => c.id === Number(initialClusterId))
      : clusters
    if (engineFilter === 'all') return base
    return base.filter((c) => c.engine === engineFilter)
  }, [allClusters, clusters, engineFilter, initialClusterId])

  const hapCount = clusters.filter((c) => c.engine === 'haproxy').length
  const ngCount = clusters.filter((c) => c.engine === 'nginx').length

  const totalNodes = clusters.reduce((s, c) => s + c.node_count, 0)
  const onlineNodes = clusters.reduce((s, c) => s + c.online_node_count, 0)
  const totalListeners = clusters.reduce((s, c) => s + c.listener_count, 0)
  const totalPools = clusters.reduce((s, c) => s + c.pool_count, 0)
  const primaryCluster = clusters[0] || allClusters[0] || null

  // Compute backend health from port member metrics when available, falling back to dashboard summary
  const memberHealth = useMemo(() => {
    const seen = new Map<number, boolean>()
    ports.forEach((p) => {
      p.members.forEach((m) => {
        const st = (m.status || '').toUpperCase()
        const ok = !st.startsWith('DOWN') && !st.startsWith('MAINT')
        seen.set(m.id, ok)
      })
    })
    if (seen.size > 0) {
      let okCount = 0
      seen.forEach((v) => {
        if (v) okCount += 1
      })
      return { total: seen.size, healthy: okCount, down: seen.size - okCount }
    }
    const tot = counts?.total_servers ?? 0
    const rdy = counts?.ready_servers ?? 0
    return { total: tot, healthy: rdy, down: Math.max(0, tot - rdy) }
  }, [ports, counts])

  if (loading && !data) {
    return (
      <div className="flex min-h-[320px] items-center justify-center">
        <Spin />
      </div>
    )
  }

  if (!data || data.cluster_count === 0) {
    return (
      <div className="sky-panel flex flex-col items-center justify-center px-6 py-24 text-center">
        <svg width="42" height="42" viewBox="0 0 24 24" fill="none" className="mb-3 opacity-70">
          <rect x="3" y="4" width="18" height="6" rx="1.5" stroke="#0064c8" strokeWidth="1.5" />
          <rect x="3" y="14" width="18" height="6" rx="1.5" stroke="#64748b" strokeWidth="1.5" />
          <circle cx="7" cy="7" r="1" fill="#0064c8" />
          <circle cx="7" cy="17" r="1" fill="#64748b" />
        </svg>
        <div className="text-[15px] font-semibold text-[#1d2129]">暂无纳管的负载均衡实例</div>
        <div className="mb-5 mt-1.5 text-[12px] text-[#646a73]">
          新建 HAProxy 或 Nginx 负载均衡实例并接入节点后，系统将自动呈现端口带宽、QPS 与实例健康态势。
        </div>
        {canCreateLB && (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => navigate('/load-balancers?create=1')}
          >
            新建负载均衡实例
          </Button>
        )}
      </div>
    )
  }

  const totalBw = activeView.inMbps + activeView.outMbps
  const expiringCerts = counts?.expiring_certs ?? 0
  const alertItems = memberHealth.down + expiringCerts + (totalNodes - onlineNodes)

  return (
    <div className="space-y-3.5">
      {/* Aliyun SLB Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">流量监控与负载均衡实例</h1>
          <span className="inline-flex h-[22px] items-center rounded-[3px] bg-[#e8f3ff] px-2 text-[11px] font-medium text-[#0064c8]">
            15s 自动采样
          </span>
          <Select
            size="middle"
            style={{ minWidth: 210 }}
            value={selectedPortKey}
            onChange={(val) => setSelectedPortKey(val)}
            options={[
              { value: 'all', label: `全部监听端口 (${ports.length})` },
              ...ports.map((p) => ({
                value: p.key,
                label: `${p.listener_name} · ${p.endpoint}`
              }))
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-[4px] border border-[#d9dfe8] bg-white">
            {(['15m', '1h', '6h', '24h'] as TimeRange[]).map((r, idx) => (
              <button
                key={r}
                type="button"
                onClick={() => setTimeRange(r)}
                className={`h-[28px] cursor-pointer border-0 px-2.5 text-[12px] transition-colors ${
                  idx > 0 ? 'border-l border-[#e5e8ef]' : ''
                } ${
                  timeRange === r
                    ? 'bg-[#0064c8] font-medium text-white'
                    : 'bg-white text-[#4e5969] hover:text-[#0064c8]'
                }`}
              >
                {r}
              </button>
            ))}
          </div>

          {canCollect && (
            <Button
              className="sky-btn-outline"
              icon={<RadarChartOutlined />}
              loading={collecting}
              onClick={handleCollectNow}
            >
              节点巡检
            </Button>
          )}

          {canCreateLB && (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => navigate('/load-balancers?create=1')}
            >
              新建负载均衡实例
            </Button>
          )}
        </div>
      </div>

      {/* 4 Structured Public-Cloud KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {/* Card 1 */}
        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>负载均衡实例与节点</span>
            <SkylineStatus
              status={
                totalNodes === 0 ? 'unknown' : onlineNodes === totalNodes ? 'online' : 'offline'
              }
              text={
                totalNodes === 0
                  ? '待接入'
                  : onlineNodes === totalNodes
                  ? '高可用正常'
                  : '节点异常'
              }
            />
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {clusters.length}
              </span>
              <span className="ml-1.5 text-[12px] text-[#646a73]">
                实例 · <span className="mono-num">{onlineNodes}/{totalNodes}</span> 节点在线
              </span>
            </div>
            <SparklineSvg
              values={[1, 1, 1, onlineNodes || 1, onlineNodes || 1]}
              color="#00b42a"
              width={66}
              height={20}
            />
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span className="truncate">
              主 VIP 节点 {primaryCluster?.vip_holder_node || '未探测'}
            </span>
            <span className="mono-num">
              {primaryCluster?.keepalived_enabled ? `VRID ${primaryCluster.vrrp_router_id}` : '-'}
            </span>
          </div>
        </div>

        {/* Card 2 */}
        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between gap-2 text-[12px] text-[#646a73]">
            <span className="whitespace-nowrap">实时总吞吐带宽</span>
            <SoftTag tone="blue" className="mono-num">
              {primaryCluster?.vip_address || '全部端口'}
            </SoftTag>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {totalBw.toFixed(1)}
              </span>
              <span className="ml-1 text-[12px] text-[#646a73]">Mbps</span>
            </div>
            <SparklineSvg
              values={activeView.outSeries}
              color="#0064c8"
              width={66}
              height={20}
            />
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              入站{' '}
              <strong className="mono-num text-[#009a29]">
                {activeView.inMbps.toFixed(1)} Mbps
              </strong>
            </span>
            <span>
              出站{' '}
              <strong className="mono-num text-[#1d2129]">
                {activeView.outMbps.toFixed(1)} Mbps
              </strong>
            </span>
          </div>
        </div>

        {/* Card 3 */}
        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>监听端口与实时并发</span>
            <SoftTag tone="purple">HTTP / TCP</SoftTag>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {totalListeners}
              </span>
              <span className="ml-1.5 text-[12px] text-[#646a73]">
                监听 · <span className="mono-num">{totalPools}</span> 服务器组
              </span>
            </div>
            <SparklineSvg
              values={activeView.qpsSeries}
              color="#0064c8"
              width={66}
              height={20}
            />
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              活跃连接 <strong className="mono-num text-[#0064c8]">{activeView.conns}</strong>
            </span>
            <span>
              请求速率 <strong className="mono-num text-[#1d2129]">{activeView.qps} QPS</strong>
            </span>
          </div>
        </div>

        {/* Card 4 */}
        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>后端健康与证书态势</span>
            <SkylineStatus
              status={alertItems > 0 ? 'down' : 'online'}
              tone={alertItems > 0 ? 'error' : 'success'}
              text={alertItems > 0 ? `${alertItems} 项待关注` : '全部健康'}
            />
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {memberHealth.healthy}/{memberHealth.total}
              </span>
              <span className="ml-1.5 text-[12px] text-[#646a73]">后端成员健康</span>
            </div>
            <SparklineSvg
              values={
                memberHealth.down > 0
                  ? [memberHealth.total, memberHealth.total, memberHealth.healthy]
                  : [1, 1, 1]
              }
              color={memberHealth.down > 0 ? '#f53f3f' : '#00b42a'}
              width={66}
              height={20}
            />
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              探活异常{' '}
              <strong
                className="mono-num"
                style={{ color: memberHealth.down > 0 ? '#cb2634' : '#1d2129' }}
              >
                {memberHealth.down}
              </strong>
            </span>
            <span>
              临期证书{' '}
              <strong
                className="mono-num"
                style={{ color: expiringCerts > 0 ? '#d25f00' : '#1d2129' }}
              >
                {expiringCerts}
              </strong>
            </span>
          </div>
        </div>
      </div>

      {/* 2-Column Main Charts & Active Port Load Ranking */}
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        <div className="sky-panel lg:col-span-7">
          <div className="sky-panel-header flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <span className="sky-panel-title">
                {chartMetric === 'bw'
                  ? '监听端口带宽趋势'
                  : chartMetric === 'conns'
                  ? '活跃并发连接趋势'
                  : '实时请求速率 (QPS) 趋势'}
              </span>
              <span className="text-[12px] text-[#86909c]">
                {activeView.title} · 最近 {timeRange}
              </span>
            </div>
            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${chartMetric === 'bw' ? 'active' : ''}`}
                onClick={() => setChartMetric('bw')}
              >
                吞吐带宽
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${chartMetric === 'conns' ? 'active' : ''}`}
                onClick={() => setChartMetric('conns')}
              >
                活跃连接
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${chartMetric === 'qps' ? 'active' : ''}`}
                onClick={() => setChartMetric('qps')}
              >
                实时 QPS
              </button>
            </div>
          </div>
          <div className="px-4 py-3">
            {chartMetric === 'bw' ? (
              <>
                <div className="mb-1 flex items-center justify-end gap-4 text-[11px] text-[#646a73]">
                  <span className="inline-flex items-center gap-1.5">
                    <i className="inline-block h-[3px] w-[10px] rounded bg-[#0064c8]" />
                    出站带宽 (Mbps)
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <i className="inline-block h-[3px] w-[10px] rounded bg-[#00b42a]" />
                    入站带宽 (Mbps)
                  </span>
                </div>
                <DualAreaBandwidthChart
                  labels={data.time_labels}
                  inSeries={activeView.inSeries}
                  outSeries={activeView.outSeries}
                />
              </>
            ) : chartMetric === 'conns' ? (
              <QpsAreaChart
                labels={data.time_labels}
                series={activeView.connsSeries}
                color="#009a29"
                metricLabel="活跃连接"
                unit=" 连接"
              />
            ) : (
              <QpsAreaChart
                labels={data.time_labels}
                series={activeView.qpsSeries}
                color="#6b21a8"
                metricLabel="请求速率"
                unit=" QPS"
              />
            )}
          </div>
        </div>

        <div className="sky-panel lg:col-span-5">
          <div className="sky-panel-header">
            <span className="sky-panel-title">活跃监听端口负载排行</span>
            <span className="text-[12px] text-[#86909c]">点击端口可联动切换趋势</span>
          </div>
          <div className="space-y-3.5 p-4">
            {rankedPorts.length === 0 ? (
              <div className="py-12 text-center text-[12px] text-[#86909c]">暂无监听端口数据</div>
            ) : (
              rankedPorts.map((p: PortMetricItem) => {
                const bw = p.in_mbps + p.out_mbps
                const score = Math.max(bw, p.active_conns * 0.25)
                const pct = Math.max(6, Math.min(100, Math.round((score / maxRankScore) * 100)))
                const isSelected = selectedPortKey === p.key
                return (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => setSelectedPortKey(isSelected ? 'all' : p.key)}
                    className={`block w-full cursor-pointer rounded-[4px] border p-1.5 text-left transition-colors ${
                      isSelected
                        ? 'border-[#b3d4ff] bg-[#f4f9ff]'
                        : 'border-transparent bg-transparent hover:bg-[#f7f8fa]'
                    }`}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[12px]">
                      <span className="flex items-center gap-1.5 truncate">
                        <ProtocolTag protocol={p.protocol} />
                        <strong className="truncate text-[#1d2129]">{p.listener_name}</strong>
                        <span className="mono-num text-[11px] text-[#86909c]">{p.endpoint}</span>
                      </span>
                      <span className="mono-num whitespace-nowrap text-[#1d2129]">
                        <strong>{bw.toFixed(1)} Mbps</strong>
                        <span className="text-[#86909c]"> · {p.active_conns} 连接</span>
                      </span>
                    </div>
                    <div className="h-[6px] w-full overflow-hidden rounded-full bg-[#edf0f5]">
                      <div
                        className="h-full rounded-full bg-[#0064c8] transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </div>
      </div>

      {/* Integrated Public-Cloud Instances Table */}
      <div className="sky-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eff1f5] px-4 py-2.5">
          <div className="alb-seg-group">
            {[
              { key: 'all' as const, label: `全部实例 (${clusters.length})` },
              { key: 'haproxy' as const, label: `HAProxy (${hapCount})` },
              { key: 'nginx' as const, label: `Nginx (${ngCount})` }
            ].map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setEngineFilter(item.key)}
                className={`alb-seg-btn ${engineFilter === item.key ? 'active' : ''}`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <Button
            size="small"
            className="sky-btn-outline"
            icon={<ReloadOutlined spin={loading} />}
            onClick={() => Promise.all([fetchMetrics(false), refreshClusters()])}
          >
            刷新列表
          </Button>
        </div>

        <Table<LBClusterItem>
          rowKey="id"
          pagination={false}
          scroll={{ x: 'max-content' }}
          dataSource={scopedClusters}
          columns={[
            {
              title: '实例名称 / 引擎',
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  <div className="flex items-center gap-2">
                    <Link
                      to={`/load-balancers/${r.id}?tab=listeners`}
                      className="font-semibold text-[#0064c8] hover:underline"
                    >
                      {r.name}
                    </Link>
                    <SoftTag
                      tone={r.engine === 'nginx' ? 'green' : 'blue'}
                      className="mono-num"
                    >
                      {r.detected_engine_version || (r.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                    </SoftTag>
                  </div>
                  {(r.environment || r.keepalived_enabled) && (
                    <div className="mt-0.5 text-[11px] text-[#86909c]">
                      {[r.environment, r.keepalived_enabled ? `VRID ${r.vrrp_router_id}` : '']
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  )}
                </div>
              )
            },
            {
              title: '服务地址 (VIP)',
              render: (_, r) =>
                r.keepalived_enabled && r.vip_address ? (
                  <div className="whitespace-nowrap">
                    <div className="mono-num font-semibold text-[#1d2129]">
                      {r.vip_address}/{r.vip_cidr}
                    </div>
                    <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                      主节点 {r.vip_holder_node || '未探测'}
                    </div>
                  </div>
                ) : (
                  <span className="text-[#86909c]">未启用</span>
                )
            },
            {
              title: '高可用节点',
              render: (_, r) => {
                const pct = r.node_count > 0 ? Math.round((r.online_node_count / r.node_count) * 100) : 0
                const fillClass =
                  pct === 100 ? '' : pct > 0 ? 'warn' : 'err'
                return (
                  <div className="whitespace-nowrap">
                    <span className="cloud-health-track">
                      <span
                        className={`cloud-health-fill ${fillClass}`}
                        style={{ display: 'block', width: `${pct}%` }}
                      />
                    </span>
                    <span className="mono-num text-[12px] text-[#1d2129]">
                      {r.online_node_count}/{r.node_count} 在线
                    </span>
                  </div>
                )
              }
            },
            {
              title: '流量链路摘要',
              render: (_, r) => (
                <div className="cloud-flow-chain mono-num">
                  <span className="cloud-flow-node">{r.listener_count} 监听</span>
                  <span className="text-[#9aa5b5]">→</span>
                  <span className="cloud-flow-node">{r.pool_count} 服务器组</span>
                  <span className="text-[#9aa5b5]">→</span>
                  <span className="cloud-flow-node">{r.node_count} 节点</span>
                </div>
              )
            },
            {
              title: '实时吞吐 (入/出)',
              render: (_, r) => {
                const m = data.instances[String(r.id)]
                const inM = m ? m.in_mbps : 0
                const outM = m ? m.out_mbps : 0
                return (
                  <span className="mono-num whitespace-nowrap">
                    <span className="text-[#009a29]">{inM.toFixed(1)}M</span>
                    {' / '}
                    <strong>{outM.toFixed(1)}M</strong>
                  </span>
                )
              }
            },
            {
              title: '并发连接',
              render: (_, r) => {
                const m = data.instances[String(r.id)]
                const conns = m
                  ? m.active_conns
                  : r.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
                return <span className="mono-num font-medium whitespace-nowrap">{conns}</span>
              }
            },
            {
              title: '操作',
              align: 'right',
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => navigate(`/load-balancers/${r.id}?tab=listeners`)}
                  >
                    监听
                  </Button>
                  <span className="ali-sep">|</span>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => navigate(`/load-balancers/${r.id}?tab=pools`)}
                  >
                    服务器组
                  </Button>
                  <span className="ali-sep">|</span>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => navigate(`/load-balancers/${r.id}?tab=nodes`)}
                  >
                    节点
                  </Button>
                </div>
              )
            }
          ]}
        />
      </div>
    </div>
  )
}
