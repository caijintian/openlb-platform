import React, { useEffect, useMemo, useState } from 'react'
import { DownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { Button, Drawer, Input, Table } from 'antd'
import { api } from '../api/client'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import type { AuditLogItem } from '../types'

type TimeFilter = 'today' | '7d' | '30d' | 'all'
type CategoryFilter = 'all' | 'change' | 'traffic' | 'sync' | 'auth' | 'failed'

function formatLocalTime(iso: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.replace('T', ' ').slice(0, 19)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`
}

function classifyAction(item: AuditLogItem): 'change' | 'traffic' | 'sync' | 'auth' | 'danger' {
  const act = (item.action || '').toLowerCase()
  if (item.status === 'failed' || act.endsWith('.delete')) return 'danger'
  if (act.startsWith('server.runtime') || act.startsWith('server.')) return 'traffic'
  if (act.includes('probe') || act.includes('sync') || act.includes('import')) return 'sync'
  if (
    act.startsWith('auth.') ||
    act.startsWith('user.') ||
    act.startsWith('role.') ||
    act.startsWith('credential.')
  ) {
    return 'auth'
  }
  return 'change'
}

function splitDetailChips(text: string): string[] {
  const cleaned = (text || '').trim()
  if (!cleaned || cleaned === '-') return []
  return cleaned
    .split(/[，,;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4)
}

function buildMiniBars(list: AuditLogItem[], buckets = 7): number[] {
  if (list.length === 0) return Array(buckets).fill(4)
  const times = list
    .map((x) => (x.created_at ? new Date(x.created_at).getTime() : 0))
    .filter((t) => t > 0)
  if (times.length === 0) return Array(buckets).fill(4)
  const minT = Math.min(...times)
  const maxT = Math.max(...times)
  const span = Math.max(maxT - minT, 60_000)
  const counts = Array(buckets).fill(0)
  times.forEach((t) => {
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((t - minT) / span) * buckets)))
    counts[idx] += 1
  })
  const peak = Math.max(...counts, 1)
  return counts.map((c) => (c === 0 ? 4 : Math.max(6, Math.round((c / peak) * 24))))
}

export const AuditLogsPage: React.FC = () => {
  const [items, setItems] = useState<AuditLogItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [inspectItem, setInspectItem] = useState<AuditLogItem | null>(null)

  const loadAudits = async () => {
    setLoading(true)
    try {
      const res = await api.get<{ total: number; items: AuditLogItem[] }>('/audit/logs', {
        params: { limit: 300 }
      })
      setItems(res.data.items)
      setTotal(res.data.total)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAudits()
  }, [])

  const timeFiltered = useMemo(() => {
    if (timeFilter === 'all') return items
    const now = new Date()
    let cutoff = 0
    if (timeFilter === 'today') {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      cutoff = start.getTime()
    } else if (timeFilter === '7d') {
      cutoff = now.getTime() - 7 * 86400_000
    } else if (timeFilter === '30d') {
      cutoff = now.getTime() - 30 * 86400_000
    }
    return items.filter((it) => {
      if (!it.created_at) return false
      return new Date(it.created_at).getTime() >= cutoff
    })
  }, [items, timeFilter])

  const stats = useMemo(() => {
    const now = new Date()
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    let todayCount = 0
    let changeCount = 0
    let trafficCount = 0
    let syncCount = 0
    let authCount = 0
    let failCount = 0
    let latestFailTime = '-'
    const userCounts = new Map<string, number>()

    const failItems: AuditLogItem[] = []
    const changeItems: AuditLogItem[] = []

    timeFiltered.forEach((it) => {
      const ts = it.created_at ? new Date(it.created_at).getTime() : 0
      if (ts >= todayStart) todayCount += 1
      if (it.username) {
        userCounts.set(it.username, (userCounts.get(it.username) || 0) + 1)
      }
      if (it.status === 'failed') {
        failCount += 1
        failItems.push(it)
        if (latestFailTime === '-' && it.created_at) {
          latestFailTime = formatLocalTime(it.created_at).slice(11)
        }
      }
      const cat = classifyAction(it)
      if (cat === 'traffic') {
        trafficCount += 1
        changeItems.push(it)
      } else if (cat === 'sync') {
        syncCount += 1
      } else if (cat === 'auth') {
        authCount += 1
      } else {
        changeCount += 1
        changeItems.push(it)
      }
    })

    let topUser = '-'
    let topUserCnt = 0
    userCounts.forEach((cnt, uname) => {
      if (cnt > topUserCnt) {
        topUser = uname
        topUserCnt = cnt
      }
    })
    const latestIp = timeFiltered.find((x) => x.client_ip)?.client_ip || '-'

    return {
      totalInWindow: timeFiltered.length,
      todayCount,
      changeCount,
      trafficCount,
      syncCount,
      authCount,
      failCount,
      latestFailTime,
      distinctUsers: userCounts.size,
      topUser,
      latestIp,
      allBars: buildMiniBars(timeFiltered),
      changeBars: buildMiniBars(changeItems),
      failBars: buildMiniBars(failItems)
    }
  }, [timeFiltered])

  const filteredItems = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return timeFiltered.filter((it) => {
      if (category === 'failed' && it.status !== 'failed') return false
      if (category !== 'all' && category !== 'failed') {
        const cat = classifyAction(it)
        if (category === 'change' && cat !== 'change' && cat !== 'danger') return false
        if (category === 'traffic' && cat !== 'traffic') return false
        if (category === 'sync' && cat !== 'sync') return false
        if (category === 'auth' && cat !== 'auth') return false
      }
      if (!kw) return true
      return (
        (it.username || '').toLowerCase().includes(kw) ||
        (it.client_ip || '').toLowerCase().includes(kw) ||
        (it.action_label || it.action || '').toLowerCase().includes(kw) ||
        (it.resource_label || it.resource || '').toLowerCase().includes(kw) ||
        (it.detail_label || it.detail || '').toLowerCase().includes(kw)
      )
    })
  }, [timeFiltered, category, keyword])

  const handleExportCsv = () => {
    const headers = ['操作时间', '操作账号', '来源IP', '操作行为', '操作对象', '行为详情', '状态']
    const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const rows = filteredItems.map((r) => [
      formatLocalTime(r.created_at),
      r.username,
      r.client_ip || '-',
      r.action_label || r.action,
      r.resource_label || r.resource || '-',
      r.detail_label || r.detail || '-',
      r.status === 'success' ? '成功' : '失败'
    ])
    const csv = '\uFEFF' + [headers, ...rows].map((row) => row.map(esc).join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = window.URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `openlb-audit-logs-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-3.5">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">操作审计日志</h1>
          <span className="inline-flex h-[22px] items-center rounded-[3px] bg-[#e8f3ff] px-2 text-[11px] font-medium text-[#0064c8]">
            全量留痕 {total} 条
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-[4px] border border-[#d9dfe8] bg-white">
            {[
              { k: 'today' as const, label: '今天' },
              { k: '7d' as const, label: '近 7 天' },
              { k: '30d' as const, label: '近 30 天' },
              { k: 'all' as const, label: '全部' }
            ].map((t, idx) => (
              <button
                key={t.k}
                type="button"
                onClick={() => setTimeFilter(t.k)}
                className={`h-[28px] cursor-pointer border-0 px-2.5 text-[12px] transition-colors ${
                  idx > 0 ? 'border-l border-[#e5e8ef]' : ''
                } ${
                  timeFilter === t.k
                    ? 'bg-[#0064c8] font-medium text-white'
                    : 'bg-white text-[#4e5969] hover:text-[#0064c8]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <Button
            className="sky-btn-outline"
            icon={<DownloadOutlined />}
            onClick={handleExportCsv}
          >
            导出 CSV
          </Button>
          <Button
            className="sky-btn-outline"
            icon={<ReloadOutlined spin={loading} />}
            onClick={loadAudits}
          >
            刷新
          </Button>
        </div>
      </div>

      {/* 4 Structured ActionTrail Audit KPI Cards (Zero Letter Avatars) */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>审计事件总数</span>
            <span className="sky-meta-badge sky-meta-badge-primary">
              {timeFilter === 'today'
                ? '今天'
                : timeFilter === '7d'
                ? '近 7 天'
                : timeFilter === '30d'
                ? '近 30 天'
                : '全量'}
            </span>
          </div>
          <div className="flex items-end justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {stats.totalInWindow}
              </span>
              <span className="ml-1 text-[12px] text-[#86909c]">条</span>
            </div>
            <div className="flex h-[24px] items-end gap-[3px]">
              {stats.allBars.map((h, i) => (
                <span
                  key={i}
                  className="inline-block w-[5px] rounded-t-[2px]"
                  style={{
                    height: `${h}px`,
                    backgroundColor: h >= 16 ? '#0064c8' : '#b3d4ff'
                  }}
                />
              ))}
            </div>
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              今日新增 <strong className="mono-num text-[#1d2129]">{stats.todayCount}</strong>
            </span>
            <span>
              历史总计 <strong className="mono-num text-[#1d2129]">{total}</strong>
            </span>
          </div>
        </div>

        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>配置变更与流量调度</span>
            <span className="audit-act-tag audit-act-change" style={{ height: 20 }}>
              高频关注
            </span>
          </div>
          <div className="flex items-end justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {stats.changeCount + stats.trafficCount}
              </span>
              <span className="ml-1 text-[12px] text-[#86909c]">次</span>
            </div>
            <div className="flex h-[24px] items-end gap-[3px]">
              {stats.changeBars.map((h, i) => (
                <span
                  key={i}
                  className="inline-block w-[5px] rounded-t-[2px]"
                  style={{
                    height: `${h}px`,
                    backgroundColor: h >= 14 ? '#0064c8' : '#b3d4ff'
                  }}
                />
              ))}
            </div>
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              规则与组变更 <strong className="mono-num text-[#1d2129]">{stats.changeCount}</strong>
            </span>
            <span>
              实时流量调控 <strong className="mono-num text-[#1d2129]">{stats.trafficCount}</strong>
            </span>
          </div>
        </div>

        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>执行失败事件</span>
            <SkylineStatus
              status={stats.failCount > 0 ? 'failed' : 'success'}
              tone={stats.failCount > 0 ? 'error' : 'success'}
              text={stats.failCount > 0 ? '需排查' : '无失败'}
            />
          </div>
          <div className="flex items-end justify-between gap-2">
            <div>
              <span
                className="mono-num text-[24px] font-semibold leading-tight"
                style={{ color: stats.failCount > 0 ? '#cb2634' : '#1d2129' }}
              >
                {stats.failCount}
              </span>
              <span className="ml-1 text-[12px] text-[#86909c]">条</span>
            </div>
            <div className="flex h-[24px] items-end gap-[3px]">
              {stats.failBars.map((h, i) => (
                <span
                  key={i}
                  className="inline-block w-[5px] rounded-t-[2px]"
                  style={{
                    height: `${h}px`,
                    backgroundColor: stats.failCount > 0 && h > 4 ? '#f53f3f' : '#e5e6eb'
                  }}
                />
              ))}
            </div>
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              最近失败 <strong className="mono-num text-[#1d2129]">{stats.latestFailTime}</strong>
            </span>
            {stats.failCount > 0 ? (
              <button
                type="button"
                onClick={() => setCategory(category === 'failed' ? 'all' : 'failed')}
                className="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-[#0064c8] hover:underline"
              >
                {category === 'failed' ? '显示全部' : '仅看失败'}
              </button>
            ) : (
              <span>全部正常</span>
            )}
          </div>
        </div>

        <div className="sky-panel flex flex-col justify-between p-4">
          <div className="mb-2 flex items-center justify-between text-[12px] text-[#646a73]">
            <span>活跃操作账号</span>
            <span className="audit-act-tag audit-act-auth" style={{ height: 20 }}>
              已鉴权
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="mono-num text-[24px] font-semibold leading-tight text-[#1d2129]">
                {stats.distinctUsers}
              </span>
              <span className="ml-1 text-[12px] text-[#86909c]">人</span>
            </div>
            <span className="mono-num text-[12px] font-medium text-[#4e5969]">{stats.topUser}</span>
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-[#f0f2f5] pt-2 text-[11px] text-[#646a73]">
            <span>
              最活跃 <strong className="mono-num text-[#1d2129]">{stats.topUser}</strong>
            </span>
            <span>
              来源 <strong className="mono-num text-[#1d2129]">{stats.latestIp}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* Category Filter Pills + Structured Table */}
      <div className="sky-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eff1f5] px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { k: 'all' as const, label: `全部事件 (${stats.totalInWindow})`, danger: false },
              { k: 'change' as const, label: `配置变更 (${stats.changeCount})`, danger: false },
              { k: 'traffic' as const, label: `流量调度 (${stats.trafficCount})`, danger: false },
              { k: 'sync' as const, label: `节点同步 (${stats.syncCount})`, danger: false },
              { k: 'auth' as const, label: `登录与权限 (${stats.authCount})`, danger: false },
              { k: 'failed' as const, label: `执行失败 (${stats.failCount})`, danger: true }
            ].map((p) => {
              const active = category === p.k
              return (
                <button
                  key={p.k}
                  type="button"
                  onClick={() => setCategory(p.k)}
                  className={`inline-flex h-[26px] cursor-pointer items-center gap-1.5 rounded-[3px] border px-2.5 text-[12px] transition-colors ${
                    p.danger
                      ? active
                        ? 'border-[#f53f3f] bg-[#ffece8] font-semibold text-[#cb2634]'
                        : 'border-[#ffccc7] bg-[#fff5f5] text-[#cb2634] hover:border-[#f53f3f]'
                      : active
                      ? 'border-[#b3d4ff] bg-[#e8f3ff] font-semibold text-[#0064c8]'
                      : 'border-[#dce1e9] bg-white text-[#4e5969] hover:border-[#b3d4ff]'
                  }`}
                >
                  {p.danger && (
                    <span className="inline-block h-[6px] w-[6px] rounded-full bg-[#f53f3f]" />
                  )}
                  <span>{p.label}</span>
                </button>
              )
            })}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[12px] text-[#646a73]">关键字</span>
            <Input
              size="small"
              style={{ width: 190, height: 28 }}
              prefix={<SearchOutlined style={{ color: '#86909c' }} />}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              allowClear
            />
          </div>
        </div>

        <Table<AuditLogItem>
          rowKey="id"
          loading={loading}
          tableLayout="auto"
          rowClassName={(r) => (r.status === 'failed' ? 'audit-row-failed' : '')}
          pagination={{ pageSize: 20, showSizeChanger: false }}
          dataSource={filteredItems}
          columns={[
            {
              title: '操作时间',
              dataIndex: 'created_at',
              width: 148,
              render: (v: string | null) => (
                <span className="mono-num whitespace-nowrap text-[12px] text-[#4e5969]">
                  {formatLocalTime(v)}
                </span>
              )
            },
            {
              title: '操作账号 / IP',
              width: 118,
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  <div className="font-semibold text-[#1d2129]">{r.username}</div>
                  <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                    {r.client_ip || '-'}
                  </div>
                </div>
              )
            },
            {
              title: '操作行为',
              width: 124,
              render: (_, r) => {
                const cat = classifyAction(r)
                return (
                  <span className={`audit-act-tag audit-act-${cat}`}>
                    {r.action_label || r.action}
                  </span>
                )
              }
            },
            {
              title: '操作对象',
              width: 145,
              ellipsis: true,
              render: (_, r) => (
                <span className="font-medium text-[#1d2129]">
                  {r.resource_label || r.resource || '-'}
                </span>
              )
            },
            {
              title: '变更摘要与上下文',
              render: (_, r) => {
                const chips = splitDetailChips(r.detail_label || r.detail || '')
                if (chips.length === 0) {
                  return <span className="text-[#86909c]">-</span>
                }
                const isFail = r.status === 'failed'
                return (
                  <div className="flex flex-wrap items-center gap-1">
                    {chips.map((c, idx) => (
                      <span key={idx} className={`audit-kv-chip ${isFail ? 'err' : ''}`}>
                        {c}
                      </span>
                    ))}
                  </div>
                )
              }
            },
            {
              title: '结果',
              dataIndex: 'status',
              width: 76,
              render: (s: string) => <SkylineStatus status={s} />
            },
            {
              title: '详情',
              width: 54,
              align: 'right',
              render: (_, r) => (
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0 }}
                  onClick={() => setInspectItem(r)}
                >
                  查看
                </Button>
              )
            }
          ]}
        />
      </div>

      {/* Audit Event Detail Drawer */}
      <Drawer
        title={
          inspectItem
            ? `审计事件详情：${inspectItem.action_label || inspectItem.action}`
            : '审计事件详情'
        }
        width={500}
        open={inspectItem !== null}
        onClose={() => setInspectItem(null)}
      >
        {inspectItem && (
          <div className="space-y-4">
            <div className="flex items-center justify-between rounded-[4px] border border-[#e5e6eb] bg-[#fafbfd] px-3.5 py-2.5">
              <div>
                <div className="text-[13px] font-semibold text-[#1d2129]">
                  {inspectItem.action_label || inspectItem.action}
                </div>
                <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                  事件编号 #AUD-{String(inspectItem.id).padStart(4, '0')} ·{' '}
                  {formatLocalTime(inspectItem.created_at)}
                </div>
              </div>
              <SkylineStatus status={inspectItem.status} />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-[4px] border border-[#eaedf2] bg-[#f8f9fc] p-3">
                <div className="text-[11px] text-[#86909c]">操作账号</div>
                <div className="mono-num mt-1 text-[13px] font-semibold text-[#1d2129]">
                  {inspectItem.username}
                </div>
              </div>
              <div className="rounded-[4px] border border-[#eaedf2] bg-[#f8f9fc] p-3">
                <div className="text-[11px] text-[#86909c]">客户端来源 IP</div>
                <div className="mono-num mt-1 text-[13px] font-semibold text-[#1d2129]">
                  {inspectItem.client_ip || '-'}
                </div>
              </div>
              <div className="rounded-[4px] border border-[#eaedf2] bg-[#f8f9fc] p-3">
                <div className="text-[11px] text-[#86909c]">操作对象</div>
                <div className="mt-1 text-[13px] font-semibold text-[#1d2129]">
                  {inspectItem.resource_label || inspectItem.resource || '-'}
                </div>
              </div>
              <div className="rounded-[4px] border border-[#eaedf2] bg-[#f8f9fc] p-3">
                <div className="text-[11px] text-[#86909c]">事件编码</div>
                <div className="mono-num mt-1 text-[12px] font-medium text-[#4e5969]">
                  {inspectItem.action}
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[12px] font-semibold text-[#1d2129]">中文行为摘要</div>
              <div className="rounded-[4px] border border-[#e5e6eb] bg-white p-3 text-[12px] leading-relaxed text-[#2c3545]">
                {inspectItem.detail_label || inspectItem.detail || '无附加明细'}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[12px] font-semibold text-[#1d2129]">原始审计元数据</div>
              <pre className="mono-num m-0 overflow-auto rounded-[4px] bg-[#1d2330] p-3 text-[11px] leading-relaxed text-[#cbd5e1]">
                {JSON.stringify(
                  {
                    id: inspectItem.id,
                    timestamp: inspectItem.created_at,
                    username: inspectItem.username,
                    client_ip: inspectItem.client_ip,
                    action: inspectItem.action,
                    resource: inspectItem.resource,
                    detail: inspectItem.detail,
                    status: inspectItem.status
                  },
                  null,
                  2
                )}
              </pre>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  )
}
