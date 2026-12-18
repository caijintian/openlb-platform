import React, { useEffect, useState } from 'react'
import { SkylineStatus } from './SkylineStatus'
import type { BackendServerItem } from '../../types'

interface WeightStepperProps {
  value: number
  disabled?: boolean
  onCommit: (nextWeight: number) => Promise<void> | void
}

export const WeightStepper: React.FC<WeightStepperProps> = ({ value, disabled, onCommit }) => {
  const [draft, setDraft] = useState(String(value))
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setDraft(String(value))
  }, [value])

  const commit = async (raw: number) => {
    const clamped = Math.max(0, Math.min(256, Math.round(raw)))
    if (clamped === value) {
      setDraft(String(value))
      return
    }
    setBusy(true)
    try {
      await onCommit(clamped)
    } finally {
      setBusy(false)
    }
  }

  const handleInputCommit = () => {
    const parsed = Number.parseInt(draft.trim(), 10)
    if (Number.isNaN(parsed)) {
      setDraft(String(value))
      return
    }
    commit(parsed)
  }

  return (
    <div className="weight-stepper">
      <button
        type="button"
        className="weight-step-btn"
        disabled={disabled || busy || value <= 0}
        onClick={() => commit(value - 1)}
        title="权重减 1"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M2 5H8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      <input
        type="text"
        inputMode="numeric"
        className="weight-val-input"
        disabled={disabled || busy}
        value={draft}
        onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
        onBlur={handleInputCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            ;(e.target as HTMLInputElement).blur()
          } else if (e.key === 'Escape') {
            setDraft(String(value))
            ;(e.target as HTMLInputElement).blur()
          }
        }}
      />
      <button
        type="button"
        className="weight-step-btn"
        disabled={disabled || busy || value >= 256}
        onClick={() => commit(value + 1)}
        title="权重加 1"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M5 2V8M2 5H8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}

export const BackendHealthBadge: React.FC<{ server: BackendServerItem }> = ({ server }) => {
  if (server.state === 'maint') {
    return <SkylineStatus status="maint" tone="warning" text="已摘流维护" />
  }
  if (server.state === 'drain') {
    return <SkylineStatus status="drain" tone="processing" text="平滑排空中" />
  }
  const rt = (server.runtime_status || '').toUpperCase()
  if (rt.startsWith('DOWN') || rt.startsWith('NOLB')) {
    return <SkylineStatus status="down" tone="error" text="探活异常" />
  }
  if (rt.startsWith('UP') || rt === 'OPEN' || rt === 'READY') {
    return <SkylineStatus status="online" tone="success" text="健康正常" />
  }
  return <SkylineStatus status="unknown" tone="default" text="待探测" />
}
