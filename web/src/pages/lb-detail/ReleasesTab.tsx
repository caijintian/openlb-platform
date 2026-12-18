import React, { useEffect, useState } from 'react'
import { CheckCircleOutlined, CloudUploadOutlined, RollbackOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Checkbox,
  Drawer,
  Popconfirm,
  Space,
  Table,
  Tabs
} from 'antd'
import { api } from '../../api/client'
import { SkylineCodeDiff } from '../../components/skyline/SkylineCodeDiff'
import { SkylineStatus } from '../../components/skyline/SkylineStatus'
import type { SnapshotItem } from '../../types'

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

interface ReleasesTabProps {
  clusterId: number
  canWrite: boolean
  onChanged?: () => Promise<void>
}

export const ReleasesTab: React.FC<ReleasesTabProps> = ({ clusterId, canWrite, onChanged }) => {
  const { message } = AntdApp.useApp()
  const [preview, setPreview] = useState<PreviewData | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotItem[]>([])
  const [editableConfig, setEditableConfig] = useState('')
  const [manualMode, setManualMode] = useState(false)
  const [canaryBackupFirst] = useState(true)
  const [syncKeepalived, setSyncKeepalived] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [lastResult, setLastResult] = useState<{ status: string; log: string } | null>(null)
  const [viewSnap, setViewSnap] = useState<SnapshotItem | null>(null)

  const loadData = async () => {
    const [pRes, sRes] = await Promise.all([
      api.get<PreviewData>(`/releases/${clusterId}/preview`),
      api.get<SnapshotItem[]>(`/releases/${clusterId}/snapshots`)
    ])
    setPreview(pRes.data)
    setEditableConfig(pRes.data.rendered_config)
    setManualMode(false)
    setSnapshots(sRes.data)
  }

  useEffect(() => {
    loadData()
  }, [clusterId])

  const executePublish = async (dryRun: boolean) => {
    setPublishing(true)
    try {
      const res = await api.post<{ status: string; publish_log: string }>(
        `/releases/${clusterId}/publish`,
        {
          canary_backup_first: canaryBackupFirst,
          dry_run: dryRun,
          override_config: manualMode ? editableConfig : null,
          sync_keepalived: syncKeepalived,
          comment: '手动重新同步节点'
        }
      )
      setLastResult({ status: res.data.status, log: res.data.publish_log })
      message.success(dryRun ? '语法预检完成' : `同步结果：${res.data.status}`)
      await loadData()
      if (onChanged) await onChanged()
    } finally {
      setPublishing(false)
    }
  }

  const executeRollback = async (snapId: number) => {
    setPublishing(true)
    try {
      const res = await api.post<{ status: string; publish_log: string }>(
        `/releases/${clusterId}/rollback/${snapId}`
      )
      setLastResult({ status: res.data.status, log: res.data.publish_log })
      message.success('已执行配置版本回滚')
      await loadData()
      if (onChanged) await onChanged()
    } finally {
      setPublishing(false)
    }
  }

  return (
    <div className="space-y-4">
      {/* Auto Hot-Reload Status Bar */}
      {canWrite && preview && (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-[#e4e7ed] bg-white px-4 py-3">
          <div className="flex flex-wrap items-center gap-4">
            <span className="text-[12px] text-[#4e5969]">
              监听与服务器组变更会自动热加载至所有节点，无需手动发布；此处用于查看配置快照与历史回滚。
            </span>
            <Checkbox
              checked={syncKeepalived}
              onChange={(e) => setSyncKeepalived(e.target.checked)}
            >
              重推时同步 Keepalived
            </Checkbox>
          </div>

          <Space size={8}>
            <Button
              icon={<CheckCircleOutlined />}
              loading={publishing}
              onClick={() => executePublish(true)}
            >
              语法预检
            </Button>
            <Popconfirm
              title="确认将当前配置立即重新热加载同步至集群节点？"
              onConfirm={() => executePublish(false)}
            >
              <Button className="sky-btn-outline" icon={<CloudUploadOutlined />} loading={publishing}>
                重新同步节点
              </Button>
            </Popconfirm>
          </Space>
        </div>
      )}

      {/* Config & Diff Viewer */}
      {preview && (
        <div className="border border-[#e4e7ed] bg-white">
          <Tabs
            className="skyline-detail-tabs"
            items={[
              {
                key: 'main',
                label: preview.engine === 'haproxy' ? 'haproxy.cfg' : 'openlb_routes.conf',
                children: (
                  <SkylineCodeDiff
                    title={
                      preview.engine === 'haproxy'
                        ? '/etc/haproxy/haproxy.cfg'
                        : '/etc/nginx/conf.d/openlb_routes.conf'
                    }
                    content={editableConfig}
                    editable={manualMode}
                    onChange={setEditableConfig}
                    extraActions={
                      canWrite && (
                        <Checkbox
                          checked={manualMode}
                          onChange={(e) => setManualMode(e.target.checked)}
                          style={{ color: '#cbd5e1', fontSize: 12 }}
                        >
                          手工微调源码
                        </Checkbox>
                      )
                    }
                  />
                )
              },
              ...(preview.engine === 'nginx'
                ? [
                    {
                      key: 'upstreams',
                      label: 'openlb_upstreams.conf',
                      children: (
                        <SkylineCodeDiff
                          title="/etc/nginx/conf.d/openlb_upstreams.conf"
                          content={preview.rendered_upstreams}
                        />
                      )
                    }
                  ]
                : []),
              {
                key: 'diff',
                label: preview.has_changes ? '版本差异 (有待发布变更)' : '版本差异 (无变更)',
                children: (
                  <SkylineCodeDiff
                    title={`Unified Diff · 当前生效版本 v${preview.current_version}`}
                    content={preview.diff || '当前渲染结果与最新快照一致，无差异行'}
                    mode="diff"
                  />
                )
              },
              {
                key: 'keepalived',
                label: 'Keepalived 主备配置',
                children: (
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <SkylineCodeDiff title="MASTER /etc/keepalived/keepalived.conf" content={preview.keepalived_master} maxHeight={360} />
                    <SkylineCodeDiff title="BACKUP /etc/keepalived/keepalived.conf" content={preview.keepalived_backup} maxHeight={360} />
                  </div>
                )
              }
            ]}
          />
        </div>
      )}

      {lastResult && (
        <SkylineCodeDiff
          title={`最近一次事务执行日志（状态：${lastResult.status}）`}
          content={lastResult.log}
          maxHeight={240}
        />
      )}

      {/* Snapshot History */}
      <div className="border border-[#e4e7ed] bg-white">
        <div className="sky-panel-header">
          <span className="sky-panel-title">历史发布快照 ({snapshots.length})</span>
        </div>
        <Table<SnapshotItem>
          rowKey="id"
          pagination={{ pageSize: 10, showSizeChanger: false }}
          dataSource={snapshots}
          columns={[
            {
              title: '版本号',
              dataIndex: 'version',
              width: 84,
              render: (v: number) => <span className="mono-num font-medium">v{v}</span>
            },
            {
              title: '发布状态',
              dataIndex: 'status',
              width: 120,
              render: (s: string) => <SkylineStatus status={s} />
            },
            {
              title: '灰度模式',
              dataIndex: 'canary_mode',
              width: 100,
              render: (v: boolean) => (
                <span className="text-[12px] text-[#5c6470]">{v ? '备机先行' : '全量下发'}</span>
              )
            },
            {
              title: '执行人',
              dataIndex: 'triggered_by',
              width: 110
            },
            {
              title: '变更摘要',
              dataIndex: 'diff_summary',
              ellipsis: true,
              render: (v: string) => <span className="text-[12px] text-[#5c6470]">{v || '-'}</span>
            },
            {
              title: '时间',
              dataIndex: 'created_at',
              width: 165,
              render: (v: string | null) => (
                <span className="mono-num text-[12px] text-[#86909c]">
                  {v ? v.replace('T', ' ').slice(0, 19) : '-'}
                </span>
              )
            },
            {
              title: '操作',
              width: 140,
              align: 'right',
              render: (_, r) => (
                <Space size={12}>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => setViewSnap(r)}
                  >
                    详情
                  </Button>
                  {canWrite && (
                    <Popconfirm
                      title={`确认将集群回滚至快照版本 v${r.version}？`}
                      onConfirm={() => executeRollback(r.id)}
                    >
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0 }}
                        icon={<RollbackOutlined />}
                      >
                        回滚
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              )
            }
          ]}
        />
      </div>

      <Drawer
        title={viewSnap ? `快照详情：v${viewSnap.version}` : '快照详情'}
        width={760}
        open={viewSnap !== null}
        onClose={() => setViewSnap(null)}
      >
        {viewSnap && (
          <div className="space-y-4">
            <SkylineCodeDiff
              title={`快照配置文件 (v${viewSnap.version})`}
              content={viewSnap.rendered_config}
              maxHeight={340}
            />
            <SkylineCodeDiff
              title="事务执行日志"
              content={viewSnap.publish_log || '无日志'}
              maxHeight={220}
            />
          </div>
        )}
      </Drawer>
    </div>
  )
}
