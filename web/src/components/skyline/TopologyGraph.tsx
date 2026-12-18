import React, { useMemo, useState } from 'react'
import { Button, Drawer, InputNumber, Popconfirm, Space } from 'antd'
import type { LBClusterItem } from '../../types'
import {
  SoftTag,
  resolveDisplayEndpointHost
} from './CloudBadges'
import { BackendHealthBadge } from './WeightStepper'

export interface TopologyPayload {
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

interface TopologyGraphProps {
  data: TopologyPayload
  canWrite: boolean
  onRuntimeControl: (
    serverId: number,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => Promise<void>
}

interface BoxCoord {
  x: number
  y: number
  w: number
  h: number
}

const COL_W = 198
const ROW_GAP = 14

function bezierPath(a: BoxCoord, b: BoxCoord): string {
  const x1 = a.x + a.w
  const y1 = a.y + a.h / 2
  const x2 = b.x
  const y2 = b.y + b.h / 2
  const dx = Math.max(36, (x2 - x1) * 0.5)
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}

function getProtoColor(proto: string): string {
  const p = (proto || '').toLowerCase()
  if (p === 'https') return '#009a29'
  if (p === 'tcp') return '#6b21a8'
  return '#0064c8'
}

function isSrvDown(s: { state: string; runtime_status: string }): boolean {
  const rt = (s.runtime_status || '').toUpperCase()
  return s.state === 'maint' || rt.startsWith('DOWN') || rt.startsWith('MAINT')
}

function getSrvLabel(s: { state: string; runtime_status: string }): { text: string; color: string } {
  const rt = (s.runtime_status || '').toUpperCase()
  if (s.state === 'maint' || rt.startsWith('MAINT')) return { text: '已摘流', color: '#cb2634' }
  if (s.state === 'drain' || rt.startsWith('DRAIN')) return { text: '排空中', color: '#d46b08' }
  if (rt.startsWith('DOWN')) return { text: '探活异常', color: '#cb2634' }
  return { text: '健康正常', color: '#009a29' }
}

export const TopologyGraph: React.FC<TopologyGraphProps> = ({
  data,
  canWrite,
  onRuntimeControl
}) => {
  const [focusListenerId, setFocusListenerId] = useState<'all' | number>('all')
  const [onlyAbnormal, setOnlyAbnormal] = useState(false)
  const [hoveredPoolId, setHoveredPoolId] = useState<number | null>(null)
  const [hoveredListenerId, setHoveredListenerId] = useState<number | null>(null)
  const [selectedServerId, setSelectedServerId] = useState<number | null>(null)
  const [weightInput, setWeightInput] = useState<number>(100)
  const [submitting, setSubmitting] = useState(false)

  const poolAbnormalSet = useMemo(() => {
    const set = new Set<number>()
    data.pools.forEach((p) => {
      if (p.servers.some((s) => isSrvDown(s) || s.state === 'drain')) {
        set.add(p.id)
      }
    })
    return set
  }, [data.pools])

  const abnormalListenerCount = useMemo(
    () =>
      data.listeners.filter(
        (lr) => lr.default_pool_id !== null && poolAbnormalSet.has(lr.default_pool_id)
      ).length,
    [data.listeners, poolAbnormalSet]
  )

  const visibleData = useMemo(() => {
    let visListeners = data.listeners
    if (focusListenerId !== 'all') {
      visListeners = visListeners.filter((lr) => lr.id === focusListenerId)
    } else if (onlyAbnormal) {
      visListeners = visListeners.filter(
        (lr) => lr.default_pool_id !== null && poolAbnormalSet.has(lr.default_pool_id)
      )
    }

    const refPoolIds = new Set(
      visListeners.map((lr) => lr.default_pool_id).filter((id): id is number => id !== null)
    )

    let visPools = data.pools
    if (focusListenerId !== 'all') {
      visPools = data.pools.filter((p) => refPoolIds.has(p.id))
    } else if (onlyAbnormal) {
      visPools = data.pools.filter((p) => poolAbnormalSet.has(p.id) || refPoolIds.has(p.id))
    }

    const visServers = visPools.flatMap((p) =>
      p.servers.map((s) => ({
        ...s,
        poolName: p.name,
        poolId: p.id
      }))
    )

    return {
      listeners: visListeners,
      pools: visPools,
      servers: visServers
    }
  }, [data, focusListenerId, onlyAbnormal, poolAbnormalSet])

  const allServersFlat = useMemo(
    () =>
      data.pools.flatMap((p) =>
        p.servers.map((s) => ({
          ...s,
          poolName: p.name,
          poolId: p.id
        }))
      ),
    [data.pools]
  )

  const selectedServer = allServersFlat.find((s) => s.id === selectedServerId) || null

  const layout = useMemo(() => {
    const colX = [16, 254, 492, 732]
    const topPad = 46

    const nodeH = 68
    const nodeCoords = new Map<number, BoxCoord>()
    data.cluster.nodes.forEach((n, i) => {
      nodeCoords.set(n.id, { x: colX[0], y: topPad + i * (nodeH + ROW_GAP), w: COL_W, h: nodeH })
    })

    const listenerH = 74
    const listenerCoords = new Map<number, BoxCoord>()
    visibleData.listeners.forEach((lr, i) => {
      listenerCoords.set(lr.id, {
        x: colX[1],
        y: topPad + i * (listenerH + ROW_GAP),
        w: COL_W,
        h: listenerH
      })
    })

    const poolH = 74
    const poolCoords = new Map<number, BoxCoord>()
    visibleData.pools.forEach((p, i) => {
      poolCoords.set(p.id, { x: colX[2], y: topPad + i * (poolH + ROW_GAP), w: COL_W, h: poolH })
    })

    const serverH = 66
    const serverCoords = new Map<number, BoxCoord>()
    visibleData.servers.forEach((s, i) => {
      serverCoords.set(s.id, {
        x: colX[3],
        y: topPad + i * (serverH + ROW_GAP),
        w: COL_W + 26,
        h: serverH
      })
    })

    const maxBottom = Math.max(
      240,
      ...[
        ...Array.from(nodeCoords.values()),
        ...Array.from(listenerCoords.values()),
        ...Array.from(poolCoords.values()),
        ...Array.from(serverCoords.values())
      ].map((b) => b.y + b.h + 28)
    )

    return {
      width: 974,
      height: maxBottom,
      colX,
      nodeCoords,
      listenerCoords,
      poolCoords,
      serverCoords
    }
  }, [data.cluster.nodes, visibleData])

  const activePoolIds = useMemo(() => {
    const set = new Set<number>()
    if (hoveredPoolId !== null) set.add(hoveredPoolId)
    if (hoveredListenerId !== null) {
      const lr = visibleData.listeners.find((l) => l.id === hoveredListenerId)
      if (lr?.default_pool_id) set.add(lr.default_pool_id)
    }
    return set
  }, [hoveredPoolId, hoveredListenerId, visibleData.listeners])

  const hasHover = hoveredPoolId !== null || hoveredListenerId !== null

  const openServerDrawer = (s: (typeof allServersFlat)[number]) => {
    setSelectedServerId(s.id)
    setWeightInput(s.weight)
  }

  const runAction = async (patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }) => {
    if (!selectedServer) return
    setSubmitting(true)
    try {
      await onRuntimeControl(selectedServer.id, patch)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="space-y-3">
      {/* Interactive Listener Focus & Anomaly Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[4px] border border-[#e5e8ef] bg-[#fafbfd] px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="alb-seg-group flex-wrap">
            <button
              type="button"
              className={`alb-seg-btn ${focusListenerId === 'all' && !onlyAbnormal ? 'active' : ''}`}
              onClick={() => {
                setFocusListenerId('all')
                setOnlyAbnormal(false)
              }}
            >
              全部链路 ({data.listeners.length})
            </button>
            {data.listeners.map((lr) => (
              <button
                key={lr.id}
                type="button"
                className={`alb-seg-btn mono-num ${focusListenerId === lr.id ? 'active' : ''}`}
                onClick={() => {
                  setFocusListenerId(lr.id)
                  setOnlyAbnormal(false)
                }}
              >
                :{lr.bind_port} {lr.name}
              </button>
            ))}
          </div>

          {abnormalListenerCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setFocusListenerId('all')
                setOnlyAbnormal((v) => !v)
              }}
              className={`cursor-pointer rounded-[4px] border px-2.5 py-1 text-[12px] transition-colors ${
                onlyAbnormal
                  ? 'border-[#ffccc7] bg-[#fff2f0] font-medium text-[#cb2634]'
                  : 'border-[#e5e8ef] bg-white text-[#4e5969] hover:border-[#d0d7e2]'
              }`}
            >
              仅看异常链路 ({abnormalListenerCount})
            </button>
          )}
        </div>

        <div className="flex items-center gap-3 text-[11px] text-[#647084]">
          <span className="inline-flex items-center gap-1">
            <i className="inline-block h-[2px] w-[10px] bg-[#0064c8]" />
            HTTP
          </span>
          <span className="inline-flex items-center gap-1">
            <i className="inline-block h-[2px] w-[10px] bg-[#009a29]" />
            HTTPS
          </span>
          <span className="inline-flex items-center gap-1">
            <i className="inline-block h-[2px] w-[10px] bg-[#6b21a8]" />
            TCP
          </span>
          <span className="inline-flex items-center gap-1 text-[#cb2634]">
            <i className="inline-block h-[2px] w-[10px] border-t border-dashed border-[#f53f3f]" />
            探活异常 / 摘流
          </span>
        </div>
      </div>

      <div className="overflow-x-auto rounded-[4px] border border-[#e5e8ef] bg-[#f8f9fb]">
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block h-auto w-full min-w-[820px]"
        >
          <defs>
            <pattern id="topo-grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#edf0f5" strokeWidth="1" />
            </pattern>
          </defs>
          <rect width={layout.width} height={layout.height} fill="url(#topo-grid)" />

          {/* Column headers */}
          {[
            { x: layout.colX[0], label: `接入节点 (${data.cluster.nodes.length})` },
            { x: layout.colX[1], label: `监听器 (${visibleData.listeners.length})` },
            { x: layout.colX[2], label: `后端服务器组 (${visibleData.pools.length})` },
            { x: layout.colX[3], label: `后端成员 (${visibleData.servers.length})` }
          ].map((col) => (
            <text
              key={col.label}
              x={col.x}
              y={26}
              fill="#4e5969"
              fontSize="12"
              fontWeight="600"
            >
              {col.label}
            </text>
          ))}

          {/* Edges: Nodes -> Listeners */}
          {data.cluster.nodes.map((n) => {
            const from = layout.nodeCoords.get(n.id)
            if (!from) return null
            return visibleData.listeners.map((lr) => {
              const to = layout.listenerCoords.get(lr.id)
              if (!to) return null
              const highlighted =
                hoveredListenerId === lr.id ||
                (hoveredPoolId !== null && lr.default_pool_id === hoveredPoolId)
              const pColor = getProtoColor(lr.protocol)
              return (
                <path
                  key={`n-${n.id}-l-${lr.id}`}
                  d={bezierPath(from, to)}
                  fill="none"
                  stroke={highlighted ? pColor : n.vip_holder ? '#94a3b8' : '#cbd5e1'}
                  strokeWidth={highlighted ? 2.2 : n.vip_holder ? 1.4 : 1.1}
                  strokeDasharray={!n.vip_holder && n.role === 'backup' ? '4 3' : undefined}
                  opacity={hasHover && !highlighted ? 0.22 : 0.9}
                />
              )
            })
          })}

          {/* Edges: Listeners -> Pools */}
          {visibleData.listeners.map((lr) => {
            if (!lr.default_pool_id) return null
            const from = layout.listenerCoords.get(lr.id)
            const to = layout.poolCoords.get(lr.default_pool_id)
            if (!from || !to) return null
            const highlighted =
              hoveredListenerId === lr.id || hoveredPoolId === lr.default_pool_id
            const pColor = getProtoColor(lr.protocol)
            return (
              <path
                key={`l-${lr.id}-p-${lr.default_pool_id}`}
                d={bezierPath(from, to)}
                fill="none"
                stroke={pColor}
                strokeWidth={highlighted ? 2.4 : 1.6}
                opacity={hasHover && !highlighted ? 0.22 : 0.85}
              />
            )
          })}

          {/* Edges: Pools -> Servers */}
          {visibleData.servers.map((s) => {
            const from = layout.poolCoords.get(s.poolId)
            const to = layout.serverCoords.get(s.id)
            if (!from || !to) return null
            const highlighted = activePoolIds.has(s.poolId)
            const down = isSrvDown(s)
            const edgeColor = down
              ? '#f53f3f'
              : s.state === 'drain'
              ? '#ff7d00'
              : highlighted
              ? '#0064c8'
              : '#00b42a'
            return (
              <path
                key={`p-${s.poolId}-s-${s.id}`}
                d={bezierPath(from, to)}
                fill="none"
                stroke={edgeColor}
                strokeWidth={highlighted || down ? 2 : 1.4}
                strokeDasharray={down || s.state !== 'ready' ? '4 3' : undefined}
                opacity={hasHover && !highlighted ? 0.22 : 0.9}
              />
            )
          })}

          {/* Layer 1: Nodes */}
          {data.cluster.nodes.map((n) => {
            const box = layout.nodeCoords.get(n.id)!
            const dotColor =
              n.status === 'online' ? '#00b42a' : n.status === 'offline' ? '#f53f3f' : '#86909c'
            const roleText = n.vip_holder
              ? '主节点 · VIP'
              : n.role === 'backup'
              ? '备节点'
              : '独立节点'
            return (
              <g key={`node-${n.id}`} transform={`translate(${box.x}, ${box.y})`}>
                <rect
                  width={box.w}
                  height={box.h}
                  rx="4"
                  fill="#ffffff"
                  stroke={n.vip_holder ? '#0064c8' : '#dce3ee'}
                  strokeWidth={n.vip_holder ? 1.5 : 1}
                />
                <circle cx="14" cy="22" r="3.5" fill={dotColor} />
                <text x="24" y="26" fontSize="13" fontWeight="600" fill="#1d2129">
                  {n.name}
                </text>
                <text
                  x={box.w - 10}
                  y="25"
                  fontSize="10"
                  textAnchor="end"
                  fill={n.vip_holder ? '#0064c8' : '#86909c'}
                  fontWeight={n.vip_holder ? '600' : '400'}
                >
                  {roleText}
                </text>
                <text
                  x="14"
                  y="49"
                  fontSize="11"
                  fill="#4e5969"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {n.address}
                </text>
                <text
                  x={box.w - 10}
                  y="49"
                  fontSize="11"
                  textAnchor="end"
                  fill="#86909c"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  连接 {n.active_conns}
                </text>
              </g>
            )
          })}

          {/* Layer 2: Listeners */}
          {visibleData.listeners.map((lr) => {
            const box = layout.listenerCoords.get(lr.id)!
            const pColor = getProtoColor(lr.protocol)
            const isHl =
              hoveredListenerId === lr.id ||
              (hoveredPoolId !== null && lr.default_pool_id === hoveredPoolId)
            const host = resolveDisplayEndpointHost(
              lr.bind_address,
              data.cluster.keepalived_enabled ? data.cluster.vip_address : undefined,
              data.cluster.nodes[0]?.address
            )
            return (
              <g
                key={`lr-${lr.id}`}
                transform={`translate(${box.x}, ${box.y})`}
                onMouseEnter={() => setHoveredListenerId(lr.id)}
                onMouseLeave={() => setHoveredListenerId(null)}
                onClick={() =>
                  setFocusListenerId((prev) => (prev === lr.id ? 'all' : lr.id))
                }
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={box.w}
                  height={box.h}
                  rx="4"
                  fill={isHl ? '#f4f9ff' : '#ffffff'}
                  stroke={isHl ? pColor : '#dce3ee'}
                  strokeWidth={isHl ? 1.5 : 1}
                />
                <rect x="0" y="8" width="3" height={box.h - 16} rx="1.5" fill={pColor} />
                <text x="12" y="24" fontSize="13" fontWeight="600" fill="#1d2129">
                  {lr.name.length > 17 ? `${lr.name.slice(0, 16)}...` : lr.name}
                </text>
                <text
                  x={box.w - 10}
                  y="23"
                  fontSize="10"
                  textAnchor="end"
                  fontWeight="600"
                  fill={lr.enabled ? '#009a29' : '#86909c'}
                >
                  {lr.enabled ? '运行中' : '已停用'}
                </text>
                <text
                  x="12"
                  y="45"
                  fontSize="11.5"
                  fontWeight="600"
                  fill={pColor}
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {lr.protocol.toUpperCase()} :{lr.bind_port}
                </text>
                <text
                  x={box.w - 10}
                  y="45"
                  fontSize="10.5"
                  textAnchor="end"
                  fill="#86909c"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {host}
                </text>
                <text
                  x="12"
                  y="62"
                  fontSize="10.5"
                  fill="#647084"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {lr.protocol === 'tcp' ? '四层透传' : (lr.domains || '全部域名').slice(0, 22)}
                </text>
              </g>
            )
          })}

          {/* Layer 3: Pools */}
          {visibleData.pools.map((p) => {
            const box = layout.poolCoords.get(p.id)!
            const isHl = activePoolIds.has(p.id)
            const okCnt = p.servers.filter((s) => !isSrvDown(s) && s.state === 'ready').length
            const totCnt = p.servers.length
            const healthColor =
              totCnt === 0
                ? '#86909c'
                : okCnt === totCnt
                ? '#009a29'
                : okCnt > 0
                ? '#d46b08'
                : '#cb2634'
            return (
              <g
                key={`pool-${p.id}`}
                transform={`translate(${box.x}, ${box.y})`}
                onMouseEnter={() => setHoveredPoolId(p.id)}
                onMouseLeave={() => setHoveredPoolId(null)}
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={box.w}
                  height={box.h}
                  rx="4"
                  fill={isHl ? '#f4f9ff' : '#ffffff'}
                  stroke={isHl ? '#0064c8' : okCnt < totCnt ? '#ffccc7' : '#dce3ee'}
                  strokeWidth={isHl ? 1.5 : 1}
                />
                <text x="12" y="24" fontSize="13" fontWeight="600" fill="#1d2129">
                  {p.name.length > 16 ? `${p.name.slice(0, 15)}...` : p.name}
                </text>
                <text
                  x={box.w - 10}
                  y="24"
                  fontSize="11"
                  fontWeight="600"
                  textAnchor="end"
                  fill={healthColor}
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {okCnt}/{totCnt} 健康
                </text>
                <text
                  x="12"
                  y="45"
                  fontSize="11"
                  fill="#4e5969"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {p.protocol.toUpperCase()} / {p.balance_algo}
                </text>
                <text
                  x="12"
                  y="62"
                  fontSize="10.5"
                  fill="#86909c"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  探活 {p.health_check_type.toUpperCase()}{' '}
                  {p.health_check_type === 'http' ? p.health_check_uri : ''}
                </text>
              </g>
            )
          })}

          {/* Layer 4: Backend Servers */}
          {visibleData.servers.map((s) => {
            const box = layout.serverCoords.get(s.id)!
            const isHl = activePoolIds.has(s.poolId) || selectedServerId === s.id
            const down = isSrvDown(s)
            const lbl = getSrvLabel(s)
            const dotColor = down ? '#f53f3f' : s.state === 'drain' ? '#ff7d00' : '#00b42a'
            return (
              <g
                key={`srv-${s.id}`}
                transform={`translate(${box.x}, ${box.y})`}
                onClick={() => openServerDrawer(s)}
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={box.w}
                  height={box.h}
                  rx="4"
                  fill={
                    selectedServerId === s.id
                      ? '#f0f6ff'
                      : down
                      ? '#fffafa'
                      : '#ffffff'
                  }
                  stroke={isHl ? '#0064c8' : down ? '#fda4af' : '#dce3ee'}
                  strokeWidth={isHl ? 1.5 : 1}
                />
                <circle cx="14" cy="22" r="3.5" fill={dotColor} />
                <text x="24" y="26" fontSize="12.5" fontWeight="600" fill="#1d2129">
                  {s.name.length > 16 ? `${s.name.slice(0, 15)}...` : s.name}
                </text>
                <text
                  x={box.w - 10}
                  y="25"
                  fontSize="10.5"
                  fontWeight="600"
                  textAnchor="end"
                  fill={lbl.color}
                >
                  {lbl.text}
                </text>
                <text
                  x="14"
                  y="49"
                  fontSize="11"
                  fill="#4e5969"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  {s.address}:{s.port}
                </text>
                <text
                  x={box.w - 10}
                  y="49"
                  fontSize="10.5"
                  textAnchor="end"
                  fill="#86909c"
                  fontFamily="JetBrains Mono, Consolas, monospace"
                >
                  权重 {s.weight} · {s.check_duration_ms}ms
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      <Drawer
        title={selectedServer ? `后端成员实时调控：${selectedServer.name}` : '后端成员实时调控'}
        width={420}
        open={selectedServer !== null}
        onClose={() => setSelectedServerId(null)}
      >
        {selectedServer && (
          <div className="space-y-5">
            <div className="rounded-[4px] border border-[#e5e8ef] bg-[#fafbfd] p-3.5 text-[12px]">
              <div className="grid grid-cols-2 gap-y-2.5">
                <div className="text-[#647084]">所属后端组</div>
                <div className="flex items-center gap-1.5">
                  <span className="mono-num font-medium text-[#1d2129]">
                    {selectedServer.poolName}
                  </span>
                  {selectedServer.is_backup && <SoftTag tone="amber">热备</SoftTag>}
                </div>
                <div className="text-[#647084]">目标地址</div>
                <div className="mono-num text-[#1d2129]">
                  {selectedServer.address}:{selectedServer.port}
                </div>
                <div className="text-[#647084]">当前健康状态</div>
                <div>
                  <BackendHealthBadge
                    server={{
                      ...selectedServer,
                      pool_id: selectedServer.poolId,
                      maxconn: 0,
                      check_enabled: true
                    }}
                  />
                </div>
                <div className="text-[#647084]">实时会话 / 延迟</div>
                <div className="mono-num text-[#1d2129]">
                  {selectedServer.active_sessions} / {selectedServer.check_duration_ms}ms
                </div>
              </div>
            </div>

            {canWrite && (
              <>
                <div>
                  <div className="mb-2 text-[12px] font-semibold text-[#4e5969]">
                    动态权重调整（0 - 256）
                  </div>
                  <Space>
                    <InputNumber
                      min={0}
                      max={256}
                      value={weightInput}
                      onChange={(v) => setWeightInput(Number(v ?? 0))}
                      style={{ width: 120 }}
                    />
                    <Button
                      type="primary"
                      loading={submitting}
                      onClick={() => runAction({ weight: weightInput })}
                    >
                      下发权重
                    </Button>
                  </Space>
                </div>

                <div className="border-t border-[#e5e8ef] pt-4">
                  <div className="mb-2 text-[12px] font-semibold text-[#4e5969]">
                    零闪断流量状态切换
                  </div>
                  <Space>
                    <Button
                      type={selectedServer.state === 'ready' ? 'primary' : 'default'}
                      disabled={selectedServer.state === 'ready'}
                      loading={submitting}
                      onClick={() => runAction({ state: 'ready' })}
                    >
                      上线
                    </Button>
                    <Popconfirm
                      title="排空模式将停止分配新连接，存量连接处理完后自然断开，确认执行？"
                      onConfirm={() => runAction({ state: 'drain' })}
                    >
                      <Button disabled={selectedServer.state === 'drain'} loading={submitting}>
                        排空
                      </Button>
                    </Popconfirm>
                    <Popconfirm
                      title="维护摘流将立即切走该节点全部流量，确认执行？"
                      onConfirm={() => runAction({ state: 'maint' })}
                    >
                      <Button danger disabled={selectedServer.state === 'maint'} loading={submitting}>
                        摘流
                      </Button>
                    </Popconfirm>
                  </Space>
                </div>
              </>
            )}
          </div>
        )}
      </Drawer>
    </div>
  )
}
