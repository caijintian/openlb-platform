import React from 'react'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'

export type SoftTone = 'blue' | 'green' | 'purple' | 'amber' | 'red' | 'slate'

export const ProtocolTag: React.FC<{ protocol: string }> = ({ protocol }) => {
  const p = (protocol || 'http').toLowerCase()
  const cls = p === 'https' ? 'proto-https' : p === 'tcp' ? 'proto-tcp' : 'proto-http'
  return <span className={`alb-proto-tag ${cls}`}>{p.toUpperCase()}</span>
}

export const SoftTag: React.FC<{
  tone?: SoftTone
  className?: string
  children: React.ReactNode
}> = ({ tone = 'slate', className = '', children }) => (
  <span className={`alb-soft-tag tone-${tone} ${className}`}>{children}</span>
)

export const InlineDotStatus: React.FC<{
  active: boolean
  activeText?: string
  inactiveText?: string
}> = ({ active, activeText = '运行中', inactiveText = '已停用' }) => (
  <span
    className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium ${
      active ? 'text-[#009a29]' : 'text-[#86909c]'
    }`}
  >
    <span className={`alb-dot ${active ? 'alb-dot-green' : 'alb-dot-gray'}`} />
    <span>{active ? activeText : inactiveText}</span>
  </span>
)

export function isServerHealthy(s: BackendServerItem): boolean {
  const rt = (s.runtime_status || '').toUpperCase()
  return s.state === 'ready' && !rt.startsWith('DOWN') && !rt.startsWith('MAINT')
}

export function getPoolHealthStats(pool?: UpstreamPoolItem | null) {
  if (!pool) return { healthy: 0, total: 0, drain: 0, maint: 0 }
  const total = pool.servers.length
  const healthy = pool.servers.filter(isServerHealthy).length
  const drain = pool.servers.filter((s) => s.state === 'drain').length
  const maint = pool.servers.filter((s) => s.state === 'maint').length
  return { healthy, total, drain, maint }
}

export const PoolHealthChip: React.FC<{
  poolName: string
  healthy: number
  total: number
  onClick?: () => void
}> = ({ poolName, healthy, total, onClick }) => {
  const dotCls =
    total === 0
      ? 'alb-dot-gray'
      : healthy === total
      ? 'alb-dot-green'
      : healthy > 0
      ? 'alb-dot-amber'
      : 'alb-dot-red'
  const txtCls =
    total === 0
      ? 'text-[#86909c]'
      : healthy === total
      ? 'text-[#009a29]'
      : healthy > 0
      ? 'text-[#d46b08]'
      : 'text-[#cb2634]'

  return (
    <span
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      title={`${poolName}（健康 ${healthy}/${total}）`}
      onClick={onClick}
      onKeyDown={onClick ? (e) => e.key === 'Enter' && onClick() : undefined}
      className={`alb-pool-chip whitespace-nowrap ${onClick ? 'clickable' : ''}`}
    >
      <span className="mono-num max-w-[122px] truncate font-medium text-[#1d2129]">
        {poolName}
      </span>
      <span
        className={`mono-num inline-flex shrink-0 items-center gap-1 text-[11.5px] font-semibold ${txtCls}`}
      >
        <span className={`alb-dot ${dotCls}`} />
        {healthy}/{total}
      </span>
    </span>
  )
}

export function resolveDisplayEndpointHost(
  bindAddress: string,
  clusterVip?: string,
  fallbackNodeIp?: string
): string {
  const raw = (bindAddress || '').trim()
  if (raw && raw !== '0.0.0.0' && raw !== '*' && raw !== '::') {
    return raw
  }
  if (clusterVip) return clusterVip
  if (fallbackNodeIp) return fallbackNodeIp
  return '0.0.0.0'
}

export function formatForwardRule(
  protocol: string,
  domains?: string,
  pathPrefix?: string
): { text: string; isCustom: boolean } {
  if ((protocol || '').toLowerCase() === 'tcp') {
    return { text: '四层透传', isCustom: false }
  }
  const dom = (domains || '').trim()
  const pth = (pathPrefix || '/').trim() || '/'
  if (!dom || dom === '*' || dom === '_') {
    return { text: `全部域名 · ${pth}`, isCustom: pth !== '/' }
  }
  return { text: `${dom} · ${pth}`, isCustom: true }
}
