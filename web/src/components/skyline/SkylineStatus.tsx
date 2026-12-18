import React from 'react'

export type StatusTone = 'success' | 'warning' | 'error' | 'processing' | 'default'

const DOT_COLOR: Record<StatusTone, string> = {
  success: '#00b42a',
  warning: '#ff7d00',
  error: '#f53f3f',
  processing: '#0064c8',
  default: '#86909c'
}

const PRESET_MAP: Record<string, { tone: StatusTone; text: string }> = {
  online: { tone: 'success', text: '在线' },
  offline: { tone: 'error', text: '离线' },
  unknown: { tone: 'default', text: '待探测' },
  ready: { tone: 'success', text: '运行中' },
  up: { tone: 'success', text: '健康正常' },
  drain: { tone: 'processing', text: '平滑排空中' },
  maint: { tone: 'warning', text: '已摘流维护' },
  down: { tone: 'error', text: '探活异常' },
  published: { tone: 'success', text: '已发布' },
  rolled_back: { tone: 'processing', text: '已回滚' },
  dry_run: { tone: 'default', text: '预检通过' },
  failed: { tone: 'error', text: '失败' },
  success: { tone: 'success', text: '成功' },
  drift: { tone: 'warning', text: '配置漂移' },
  clean: { tone: 'success', text: '一致' },
  enabled: { tone: 'success', text: '运行中' },
  disabled: { tone: 'default', text: '已停止' }
}

interface SkylineStatusProps {
  status: string
  tone?: StatusTone
  text?: React.ReactNode
}

export const SkylineStatus: React.FC<SkylineStatusProps> = ({ status, tone, text }) => {
  const preset = PRESET_MAP[status.toLowerCase()] || { tone: 'default' as StatusTone, text: status }
  const resolvedTone = tone ?? preset.tone
  const resolvedText = text ?? preset.text

  return (
    <span className={`cloud-status-pill tone-${resolvedTone}`}>
      <span
        className="inline-block h-[6px] w-[6px] flex-shrink-0 rounded-full"
        style={{ backgroundColor: DOT_COLOR[resolvedTone] }}
      />
      <span>{resolvedText}</span>
    </span>
  )
}
