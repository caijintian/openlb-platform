import React, { useEffect, useState } from 'react'
import { SearchOutlined } from '@ant-design/icons'
import { Badge, Button, Card, Input, Select, Space, Table } from 'antd'
import { api } from '../api/client'
import type { AuditLogItem } from '../types'

export const AuditLogsPage: React.FC = () => {
  const [items, setItems] = useState<AuditLogItem[]>([])
  const [total, setTotal] = useState(0)
  const [usernameFilter, setUsernameFilter] = useState('')
  const [actionFilter, setActionFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [loading, setLoading] = useState(false)

  const loadAudits = async () => {
    setLoading(true)
    try {
      const params: Record<string, string | number> = { limit: 100 }
      if (usernameFilter.trim()) params.username = usernameFilter.trim()
      if (actionFilter.trim()) params.action = actionFilter.trim()
      if (statusFilter) params.status = statusFilter
      const res = await api.get<{ total: number; items: AuditLogItem[] }>('/audit/logs', { params })
      setItems(res.data.items)
      setTotal(res.data.total)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAudits()
  }, [])

  return (
    <Card
      size="small"
      bordered={false}
      title={`操作审计 (${total})`}
      extra={
        <Space size={8} wrap>
          <span className="text-xs text-[#4e5969]">账号</span>
          <Input
            size="small"
            style={{ width: 120 }}
            value={usernameFilter}
            onChange={(e) => setUsernameFilter(e.target.value)}
          />
          <span className="text-xs text-[#4e5969]">动作</span>
          <Input
            size="small"
            style={{ width: 140 }}
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
          />
          <span className="text-xs text-[#4e5969]">状态</span>
          <Select
            size="small"
            style={{ width: 100 }}
            value={statusFilter}
            onChange={(v) => setStatusFilter(v)}
            options={[
              { value: '', label: '全部' },
              { value: 'success', label: 'success' },
              { value: 'failed', label: 'failed' }
            ]}
          />
          <Button
            type="primary"
            size="small"
            icon={<SearchOutlined />}
            loading={loading}
            onClick={loadAudits}
          >
            查询
          </Button>
        </Space>
      }
    >
      <Table<AuditLogItem>
        rowKey="id"
        size="small"
        loading={loading}
        pagination={{ pageSize: 15 }}
        dataSource={items}
        columns={[
          {
            title: '时间',
            dataIndex: 'created_at',
            width: 170,
            render: (v: string | null) => (
              <span className="font-mono text-xs text-[#4e5969]">
                {v ? v.replace('T', ' ').slice(0, 19) : '-'}
              </span>
            )
          },
          { title: '操作账号', dataIndex: 'username', width: 110 },
          {
            title: '来源 IP',
            dataIndex: 'client_ip',
            width: 130,
            render: (v: string) => <span className="font-mono text-xs">{v || '-'}</span>
          },
          {
            title: '动作',
            dataIndex: 'action',
            width: 180,
            render: (v: string) => <span className="font-mono text-xs text-[#1677ff]">{v}</span>
          },
          {
            title: '资源对象',
            dataIndex: 'resource',
            ellipsis: true,
            render: (v: string) => <span className="font-mono text-xs">{v || '-'}</span>
          },
          {
            title: '详情',
            dataIndex: 'detail',
            ellipsis: true,
            render: (v: string) => <span className="text-xs text-[#4e5969]">{v || '-'}</span>
          },
          {
            title: '结果',
            dataIndex: 'status',
            width: 100,
            align: 'right',
            render: (s: string) => (
              <Badge status={s === 'success' ? 'success' : 'error'} text={s} />
            )
          }
        ]}
      />
    </Card>
  )
}
