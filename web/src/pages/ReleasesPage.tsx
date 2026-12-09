import React, { useEffect, useState } from 'react'
import { CheckCircleOutlined, CloudUploadOutlined, CopyOutlined, RollbackOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Badge,
  Button,
  Card,
  Checkbox,
  Input,
  Popconfirm,
  Space,
  Table,
  Tabs,
  Tag
} from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { SnapshotItem } from '../types'

interface PreviewData {
  cluster_id: number
  cluster_name: string
  engine: 'haproxy' | 'nginx'
  current_version: number
  rendered_config: string
  rendered_upstreams: string
  keepalived_master: string
  keepalived_backup: string
  diff: string
  has_changes: boolean
}

export const ReleasesPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite } = useAuth()
  const { activeClusterId } = useCluster()
  const [preview, setPreview] = useState<PreviewData | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotItem[]>([])
  const [editableConfig, setEditableConfig] = useState('')
  const [manualMode, setManualMode] = useState(false)
  const [canaryBackupFirst, setCanaryBackupFirst] = useState(true)
  const [syncKeepalived, setSyncKeepalived] = useState(false)
  const [comment, setComment] = useState('')
  const [publishing, setPublishing] = useState(false)
  const [lastResult, setLastResult] = useState<{ status: string; log: string } | null>(null)

  const loadData = async (cid: number) => {
    const [pRes, sRes] = await Promise.all([
      api.get<PreviewData>(`/releases/${cid}/preview`),
      api.get<SnapshotItem[]>(`/releases/${cid}/snapshots`)
    ])
    setPreview(pRes.data)
    setEditableConfig(pRes.data.rendered_config)
    setManualMode(false)
    setSnapshots(sRes.data)
  }

  useEffect(() => {
    if (activeClusterId !== null) loadData(activeClusterId)
  }, [activeClusterId])

  const executePublish = async (dryRun: boolean) => {
    if (activeClusterId === null) return
    setPublishing(true)
    try {
      const res = await api.post<{ status: string; publish_log: string }>(
        `/releases/${activeClusterId}/publish`,
        {
          canary_backup_first: canaryBackupFirst,
          dry_run: dryRun,
          override_config: manualMode ? editableConfig : null,
          sync_keepalived: syncKeepalived,
          comment
        }
      )
      setLastResult({ status: res.data.status, log: res.data.publish_log })
      setComment('')
      message.success(dryRun ? '预检暂存完成' : `发布事务状态: ${res.data.status}`)
      await loadData(activeClusterId)
    } finally {
      setPublishing(false)
    }
  }

  const executeRollback = async (snapId: number) => {
    if (activeClusterId === null) return
    setPublishing(true)
    try {
      const res = await api.post<{ status: string; publish_log: string }>(
        `/releases/${activeClusterId}/rollback/${snapId}`
      )
      setLastResult({ status: res.data.status, log: res.data.publish_log })
      message.success('已触发版本回滚')
      await loadData(activeClusterId)
    } finally {
      setPublishing(false)
    }
  }

  const copyCode = async (text: string) => {
    await navigator.clipboard.writeText(text)
    message.success('已复制到剪贴板')
  }

  const tabItems = preview
    ? [
        {
          key: 'main',
          label: preview.engine === 'haproxy' ? 'haproxy.cfg' : 'openlb_routes.conf',
          children: (
            <div className="overflow-hidden rounded border border-[#2b3140]">
              <div className="code-viewer-header">
                <span>
                  {preview.engine === 'haproxy'
                    ? '/etc/haproxy/haproxy.cfg'
                    : '/etc/nginx/conf.d/openlb_routes.conf'}
                </span>
                <Space size={12}>
                  {canWrite && (
                    <Checkbox
                      checked={manualMode}
                      onChange={(e) => setManualMode(e.target.checked)}
                      style={{ color: '#cbd5e1', fontSize: 12 }}
                    >
                      手工微调源码
                    </Checkbox>
                  )}
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    style={{ color: '#94a3b8' }}
                    onClick={() => copyCode(editableConfig)}
                  >
                    复制
                  </Button>
                </Space>
              </div>
              <textarea
                rows={16}
                className="code-viewer block w-full border-0 p-4 focus:outline-none"
                value={editableConfig}
                readOnly={!manualMode}
                onChange={(e) => setEditableConfig(e.target.value)}
              />
            </div>
          )
        },
        ...(preview.engine === 'nginx'
          ? [
              {
                key: 'upstreams',
                label: 'openlb_upstreams.conf',
                children: (
                  <div className="overflow-hidden rounded border border-[#2b3140]">
                    <div className="code-viewer-header">
                      <span>/etc/nginx/conf.d/openlb_upstreams.conf</span>
                      <Button
                        type="text"
                        size="small"
                        icon={<CopyOutlined />}
                        style={{ color: '#94a3b8' }}
                        onClick={() => copyCode(preview.rendered_upstreams)}
                      >
                        复制
                      </Button>
                    </div>
                    <pre className="code-viewer m-0 p-4" style={{ maxHeight: 380 }}>
                      {preview.rendered_upstreams}
                    </pre>
                  </div>
                )
              }
            ]
          : []),
        {
          key: 'diff',
          label: '版本对比',
          children: (
            <div className="code-viewer p-4" style={{ maxHeight: 380 }}>
              {preview.diff ? (
                preview.diff.split('\n').map((ln, idx) => (
                  <div
                    key={idx}
                    style={{
                      background:
                        ln.startsWith('+') && !ln.startsWith('+++')
                          ? 'rgba(34, 197, 94, 0.14)'
                          : ln.startsWith('-') && !ln.startsWith('---')
                          ? 'rgba(239, 68, 68, 0.14)'
                          : 'transparent',
                      color:
                        ln.startsWith('+') && !ln.startsWith('+++')
                          ? '#86efac'
                          : ln.startsWith('-') && !ln.startsWith('---')
                          ? '#fca5a5'
                          : ln.startsWith('@@')
                          ? '#7dd3fc'
                          : '#cbd5e1'
                    }}
                  >
                    {ln}
                  </div>
                ))
              ) : (
                <span style={{ color: '#94a3b8' }}>当前配置与最近快照无差异</span>
              )}
            </div>
          )
        },
        ...(preview.keepalived_master
          ? [
              {
                key: 'keepalived',
                label: 'Keepalived',
                children: (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <pre className="code-viewer m-0 p-4" style={{ maxHeight: 360 }}>
                      {preview.keepalived_master}
                    </pre>
                    <pre className="code-viewer m-0 p-4" style={{ maxHeight: 360 }}>
                      {preview.keepalived_backup}
                    </pre>
                  </div>
                )
              }
            ]
          : [])
      ]
    : []

  return (
    <div className="space-y-4">
      {preview && (
        <Card
          size="small"
          bordered={false}
          title={
            <Space>
              <span>配置渲染与发布 · {preview.cluster_name}</span>
              <Tag color="blue">v{preview.current_version}</Tag>
              {preview.has_changes && <Tag color="orange">有未发布修改</Tag>}
            </Space>
          }
        >
          <Tabs size="small" items={tabItems} />

          {canWrite && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#f2f3f5] pt-4">
              <Space size={16} wrap>
                <Space size={6}>
                  <span className="text-xs text-[#4e5969]">变更备注</span>
                  <Input
                    size="small"
                    style={{ width: 220 }}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                </Space>
                <Checkbox
                  checked={canaryBackupFirst}
                  onChange={(e) => setCanaryBackupFirst(e.target.checked)}
                >
                  备机先行发布
                </Checkbox>
                <Checkbox
                  checked={syncKeepalived}
                  onChange={(e) => setSyncKeepalived(e.target.checked)}
                >
                  同步 Keepalived
                </Checkbox>
              </Space>

              <Space>
                <Button
                  icon={<CheckCircleOutlined />}
                  loading={publishing}
                  onClick={() => executePublish(true)}
                >
                  预检暂存
                </Button>
                <Popconfirm
                  title="确认按当前策略推送配置并重载目标节点服务？"
                  onConfirm={() => executePublish(false)}
                >
                  <Button type="primary" icon={<CloudUploadOutlined />} loading={publishing}>
                    推送发布
                  </Button>
                </Popconfirm>
              </Space>
            </div>
          )}
        </Card>
      )}

      {lastResult && (
        <Card size="small" bordered={false} title={`事务执行输出 · ${lastResult.status}`}>
          <pre className="code-viewer m-0 p-3" style={{ maxHeight: 220 }}>
            {lastResult.log}
          </pre>
        </Card>
      )}

      <Card size="small" bordered={false} title="历史快照与版本回滚">
        <Table<SnapshotItem>
          rowKey="id"
          size="small"
          pagination={{ pageSize: 10 }}
          dataSource={snapshots}
          columns={[
            {
              title: '版本号',
              dataIndex: 'version',
              render: (v: number) => <span className="font-mono font-medium">v{v}</span>
            },
            {
              title: '发布状态',
              dataIndex: 'status',
              render: (s: string) => (
                <Badge
                  status={
                    s === 'published' || s === 'rolled_back'
                      ? 'success'
                      : s === 'failed'
                      ? 'error'
                      : 'processing'
                  }
                  text={s}
                />
              )
            },
            {
              title: '发布策略',
              dataIndex: 'canary_mode',
              render: (v: boolean) => (v ? '备机先行' : '全量顺序')
            },
            { title: '操作人', dataIndex: 'triggered_by' },
            {
              title: '时间',
              dataIndex: 'created_at',
              render: (v: string | null) => (
                <span className="font-mono text-xs text-[#4e5969]">
                  {v ? v.replace('T', ' ').slice(0, 19) : '-'}
                </span>
              )
            },
            {
              title: '操作',
              align: 'right',
              render: (_, r) =>
                canWrite && (
                  <Popconfirm
                    title={`确认回滚至快照 v${r.version}？`}
                    onConfirm={() => executeRollback(r.id)}
                  >
                    <Button type="link" size="small" icon={<RollbackOutlined />}>
                      回滚
                    </Button>
                  </Popconfirm>
                )
            }
          ]}
        />
      </Card>
    </div>
  )
}
