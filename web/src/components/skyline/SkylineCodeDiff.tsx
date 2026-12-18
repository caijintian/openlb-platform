import React from 'react'
import { CopyOutlined } from '@ant-design/icons'
import { App as AntdApp, Button } from 'antd'

interface SkylineCodeDiffProps {
  title: string
  content: string
  mode?: 'code' | 'diff'
  editable?: boolean
  onChange?: (val: string) => void
  extraActions?: React.ReactNode
  maxHeight?: number
}

export const SkylineCodeDiff: React.FC<SkylineCodeDiffProps> = ({
  title,
  content,
  mode = 'code',
  editable = false,
  onChange,
  extraActions,
  maxHeight = 420
}) => {
  const { message } = AntdApp.useApp()

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content)
    message.success('已复制到剪贴板')
  }

  const lines = (content || '').split('\n')

  return (
    <div className="sky-code-shell">
      <div className="sky-code-bar">
        <span>{title}</span>
        <div className="flex items-center gap-3">
          {extraActions}
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            style={{ color: '#9aa5b5', height: 22 }}
            onClick={handleCopy}
          >
            复制
          </Button>
        </div>
      </div>

      {editable ? (
        <textarea
          rows={18}
          className="sky-code-pre block w-full border-0 p-3 focus:outline-none"
          style={{ minHeight: 320, maxHeight }}
          value={content}
          onChange={(e) => onChange?.(e.target.value)}
        />
      ) : (
        <div className="sky-code-pre py-2" style={{ maxHeight }}>
          {lines.map((line, idx) => {
            let rowClass = 'sky-diff-line'
            if (mode === 'diff') {
              if (line.startsWith('@@')) rowClass += ' sky-diff-hunk'
              else if (line.startsWith('+') && !line.startsWith('+++')) rowClass += ' sky-diff-add'
              else if (line.startsWith('-') && !line.startsWith('---')) rowClass += ' sky-diff-del'
            }
            return (
              <div key={idx} className={rowClass}>
                <span className="sky-diff-ln">{idx + 1}</span>
                <span>{line || ' '}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
