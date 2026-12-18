import React, { useState } from 'react'
import { CloseOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { Button, Input, Select } from 'antd'

export interface FilterFieldDef {
  key: string
  label: string
  options?: { value: string; label: string }[]
}

export interface ActiveFilterItem {
  key: string
  label: string
  value: string
  displayValue: string
}

interface SkylineTableToolbarProps {
  leftActions?: React.ReactNode
  filterFields?: FilterFieldDef[]
  activeFilters?: ActiveFilterItem[]
  onAddFilter?: (item: ActiveFilterItem) => void
  onRemoveFilter?: (key: string) => void
  onClearFilters?: () => void
  onRefresh?: () => void
  refreshing?: boolean
}

export const SkylineTableToolbar: React.FC<SkylineTableToolbarProps> = ({
  leftActions,
  filterFields = [],
  activeFilters = [],
  onAddFilter,
  onRemoveFilter,
  onClearFilters,
  onRefresh,
  refreshing
}) => {
  const [selectedFieldKey, setSelectedFieldKey] = useState<string>(filterFields[0]?.key || '')
  const [inputVal, setInputVal] = useState('')

  const currentField = filterFields.find((f) => f.key === selectedFieldKey) || filterFields[0]

  const commitTextFilter = () => {
    if (!currentField || !onAddFilter) return
    const trimmed = inputVal.trim()
    if (!trimmed) return
    onAddFilter({
      key: currentField.key,
      label: currentField.label,
      value: trimmed,
      displayValue: trimmed
    })
    setInputVal('')
  }

  const commitSelectFilter = (val: string) => {
    if (!currentField || !onAddFilter || !val) return
    const opt = currentField.options?.find((o) => o.value === val)
    onAddFilter({
      key: currentField.key,
      label: currentField.label,
      value: val,
      displayValue: opt ? opt.label : val
    })
  }

  return (
    <div className="border-b border-[#e4e7ed] bg-white px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">{leftActions}</div>

        <div className="flex flex-wrap items-center gap-2">
          {filterFields.length > 0 && currentField && (
            <div className="flex items-center">
              <Select
                size="middle"
                style={{ width: 108 }}
                value={currentField.key}
                onChange={(k) => {
                  setSelectedFieldKey(k)
                  setInputVal('')
                }}
                options={filterFields.map((f) => ({ value: f.key, label: f.label }))}
              />
              {currentField.options ? (
                <Select
                  size="middle"
                  style={{ width: 156, marginLeft: -1 }}
                  value={undefined}
                  onChange={commitSelectFilter}
                  options={currentField.options}
                />
              ) : (
                <>
                  <Input
                    size="middle"
                    style={{ width: 180, marginLeft: -1 }}
                    value={inputVal}
                    onChange={(e) => setInputVal(e.target.value)}
                    onPressEnter={commitTextFilter}
                  />
                  <Button
                    size="middle"
                    icon={<SearchOutlined />}
                    style={{ marginLeft: -1 }}
                    onClick={commitTextFilter}
                  />
                </>
              )}
            </div>
          )}

          {onRefresh && (
            <Button
              size="middle"
              icon={<ReloadOutlined spin={refreshing} />}
              onClick={onRefresh}
              title="刷新数据"
            />
          )}
        </div>
      </div>

      {activeFilters.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[#eef0f4] pt-2.5">
          <span className="text-[12px] text-[#86909c]">当前筛选：</span>
          {activeFilters.map((f) => (
            <span
              key={f.key}
              className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#b8d5ff] bg-[#f0f6ff] px-2 py-0.5 text-[12px] text-[#0052cc]"
            >
              <span>
                {f.label}: {f.displayValue}
              </span>
              {onRemoveFilter && (
                <button
                  type="button"
                  onClick={() => onRemoveFilter(f.key)}
                  className="cursor-pointer border-0 bg-transparent p-0 text-[#0052cc] hover:text-[#f5222d]"
                >
                  <CloseOutlined style={{ fontSize: 10 }} />
                </button>
              )}
            </span>
          ))}
          {onClearFilters && (
            <button
              type="button"
              onClick={onClearFilters}
              className="cursor-pointer border-0 bg-transparent px-1 text-[12px] text-[#0068ff] hover:underline"
            >
              清空全部
            </button>
          )}
        </div>
      )}
    </div>
  )
}
