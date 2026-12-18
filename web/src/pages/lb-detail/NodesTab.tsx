import React, { useEffect, useState } from 'react'
import {
  FileTextOutlined,
  PlusOutlined,
  RadarChartOutlined,
  SearchOutlined
} from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Table
} from 'antd'
import { api } from '../../api/client'
import { InlineDotStatus, SoftTag } from '../../components/skyline/CloudBadges'
import { SkylineCodeDiff } from '../../components/skyline/SkylineCodeDiff'
import { SkylineTableToolbar } from '../../components/skyline/SkylineTableToolbar'
import type { CredentialItem, LBClusterItem, LBNodeItem } from '../../types'

interface NodesTabProps {
  cluster: LBClusterItem
  canManageNode: boolean
  onChanged: () => Promise<void>
  onProbe: () => Promise<void>
  probing: boolean
}

const ROLE_LABELS: Record<string, string> = {
  master: '主节点',
  backup: '备节点',
  standalone: '独立节点'
}

export const NodesTab: React.FC<NodesTabProps> = ({
  cluster,
  canManageNode,
  onChanged,
  onProbe,
  probing
}) => {
  const { message } = AntdApp.useApp()
  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editingNode, setEditingNode] = useState<LBNodeItem | null>(null)
  const [form] = Form.useForm()
  const authMethod = Form.useWatch('auth_method', form) || 'password'

  const [logNode, setLogNode] = useState<LBNodeItem | null>(null)
  const [logType, setLogType] = useState<'access' | 'error'>('access')
  const [logFilter, setLogFilter] = useState('')
  const [logText, setLogText] = useState('')
  const [logLoading, setLogLoading] = useState(false)

  useEffect(() => {
    if (!canManageNode) return
    api
      .get<CredentialItem[]>('/credentials')
      .then((r) => setCreds(r.data))
      .catch(() => {})
  }, [canManageNode])

  const openAddDrawer = () => {
    setEditingNode(null)
    form.resetFields()
    form.setFieldsValue({
      ssh_port: 22,
      ssh_user: 'root',
      auth_method: creds.length > 0 ? 'credential' : 'password',
      credential_id: creds[0]?.id
    })
    setDrawerOpen(true)
  }

  const openEditDrawer = (node: LBNodeItem) => {
    setEditingNode(node)
    form.resetFields()
    form.setFieldsValue({
      name: node.name,
      address: node.address,
      ssh_port: node.ssh_port,
      ssh_user: node.ssh_user,
      auth_method: node.auth_method,
      credential_id: node.credential_id ?? undefined
    })
    setDrawerOpen(true)
  }

  const handleSaveNode = async (values: any) => {
    if (editingNode) {
      const payload = { ...values }
      if (!payload.password) delete payload.password
      if (!payload.private_key) delete payload.private_key
      await api.put(`/clusters/nodes/${editingNode.id}`, payload)
      message.success('节点认证信息已更新')
    } else {
      await api.post('/clusters/nodes', { ...values, cluster_id: cluster.id })
      message.success('计算节点已接入，已完成 VIP 与存量监听自动发现')
    }
    setDrawerOpen(false)
    setEditingNode(null)
    form.resetFields()
    await onChanged()
  }

  const handleRemoveNode = async (nodeId: number) => {
    await api.delete(`/clusters/nodes/${nodeId}`)
    message.success('节点已移除')
    await onChanged()
  }

  const fetchLogs = async (node: LBNodeItem, t: 'access' | 'error', filter: string) => {
    setLogLoading(true)
    try {
      const res = await api.get<{ ok: boolean; content: string }>(
        `/clusters/nodes/${node.id}/logs`,
        {
          params: { log_type: t, status_filter: filter, lines: 150 }
        }
      )
      setLogText(res.data.content)
    } finally {
      setLogLoading(false)
    }
  }

  return (
    <div className="border border-[#e3e9ef]">
      <SkylineTableToolbar
        leftActions={
          canManageNode && (
            <>
              <Button type="primary" icon={<PlusOutlined />} onClick={openAddDrawer}>
                接入节点
              </Button>
              <Button
                className="sky-btn-outline"
                icon={<RadarChartOutlined />}
                loading={probing}
                onClick={onProbe}
              >
                立即巡检节点
              </Button>
            </>
          )
        }
        onRefresh={onChanged}
      />

      <Table<LBNodeItem>
        rowKey="id"
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={cluster.nodes}
        columns={[
          {
            title: '节点名称',
            dataIndex: 'name',
            render: (v: string, r) => (
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="font-semibold text-[#181d28]">{v}</span>
                {r.vip_holder && cluster.vip_address && (
                  <SoftTag tone="blue" className="mono-num">
                    VIP {cluster.vip_address}
                  </SoftTag>
                )}
              </div>
            )
          },
          {
            title: '主机地址',
            width: 168,
            render: (_, r) => (
              <span className="mono-num whitespace-nowrap text-[12px] text-[#4a5974]">
                {r.ssh_user}@{r.address}:{r.ssh_port}
              </span>
            )
          },
          {
            title: '高可用状态',
            width: 148,
            render: (_, r) => {
              if (cluster.keepalived_enabled && cluster.vip_address) {
                if (r.vip_holder) {
                  return cluster.vip_failover_active ? (
                    <SoftTag tone="amber">主节点 · 备机接管 VIP</SoftTag>
                  ) : (
                    <SoftTag tone="blue">主节点 · VIP 承载</SoftTag>
                  )
                }
                if (r.role === 'master') {
                  return <SoftTag tone="amber">主节点 · VIP 未挂载</SoftTag>
                }
                return <SoftTag tone="slate">备节点 · 热备待命</SoftTag>
              }
              return <SoftTag tone="slate">{ROLE_LABELS[r.role] || '独立节点'}</SoftTag>
            }
          },
          {
            title: '运行状态',
            width: 96,
            render: (_, r) => (
              <div>
                <InlineDotStatus
                  active={r.status === 'online'}
                  activeText="在线"
                  inactiveText={r.status === 'degraded' ? '异常' : '离线'}
                />
                {r.status !== 'online' && r.last_error && (
                  <div className="mt-0.5 text-[11px] text-[#cb2634]">{r.last_error}</div>
                )}
              </div>
            )
          },
          {
            title: '引擎版本',
            dataIndex: 'engine_version',
            width: 128,
            render: (v: string) => {
              if (!v) {
                return <span className="text-[12px] text-[#86909c]">待探测</span>
              }
              if (v === '未安装') {
                return <SoftTag tone="red">未安装</SoftTag>
              }
              return (
                <SoftTag tone={cluster.engine === 'nginx' ? 'green' : 'blue'} className="mono-num">
                  {v}
                </SoftTag>
              )
            }
          },
          {
            title: '活跃连接',
            dataIndex: 'active_conns',
            width: 84,
            render: (v: number) => <span className="mono-num text-[12px]">{v}</span>
          },
          {
            title: '操作',
            width: 186,
            align: 'right',
            render: (_, r) => (
              <div className="whitespace-nowrap">
                {canManageNode && (
                  <>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => openEditDrawer(r)}
                    >
                      修改认证
                    </Button>
                    <span className="ali-sep">|</span>
                  </>
                )}
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0 }}
                  icon={<FileTextOutlined />}
                  onClick={() => {
                    setLogNode(r)
                    setLogType('access')
                    setLogFilter('')
                    fetchLogs(r, 'access', '')
                  }}
                >
                  运行日志
                </Button>
                {canManageNode && (
                  <>
                    <span className="ali-sep">|</span>
                    <Popconfirm
                      title="确认从实例中移除该节点？"
                      onConfirm={() => handleRemoveNode(r.id)}
                    >
                      <Button type="link" size="small" danger style={{ padding: 0 }}>
                        移除
                      </Button>
                    </Popconfirm>
                  </>
                )}
              </div>
            )
          }
        ]}
      />

      {/* Clean Cloud-Style Node Onboarding Drawer (Zero Underlying Paths) */}
      <Drawer
        title={editingNode ? `修改节点认证：${editingNode.name}` : `接入计算节点：${cluster.name}`}
        width={480}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => form.submit()}>
              保存并自动探测
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleSaveNode}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="节点名称" name="name" rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item label="主机 IP 地址" name="address" rules={[{ required: true }]}>
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="SSH 端口" name="ssh_port" rules={[{ required: true }]}>
              <InputNumber min={1} max={65535} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="SSH 用户名" name="ssh_user" rules={[{ required: true }]}>
              <Input className="mono-num" />
            </Form.Item>
          </div>

          <Form.Item label="SSH 认证方式" name="auth_method" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'credential', label: '引用平台 SSH 凭据库' },
                { value: 'password', label: '独立密码直连' },
                { value: 'key', label: '独立私钥直连' }
              ]}
            />
          </Form.Item>

          {authMethod === 'password' && (
            <Form.Item label="SSH 密码（修改时留空则保持不变）" name="password">
              <Input.Password />
            </Form.Item>
          )}
          {authMethod === 'key' && (
            <Form.Item label="SSH 私钥原文" name="private_key">
              <Input.TextArea rows={5} className="mono-num" />
            </Form.Item>
          )}
          {authMethod === 'credential' && (
            <Form.Item label="选择平台 SSH 凭据" name="credential_id" rules={[{ required: true }]}>
              <Select
                options={creds.map((c) => ({ value: c.id, label: `${c.name} (${c.username})` }))}
              />
            </Form.Item>
          )}
        </Form>
      </Drawer>

      <Drawer
        title={logNode ? `节点运行日志：${logNode.name} (${logNode.address})` : '节点运行日志'}
        width={760}
        open={logNode !== null}
        onClose={() => setLogNode(null)}
      >
        {logNode && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <Space size={6}>
                <span className="text-[12px] text-[#5f708a]">日志类型</span>
                <Select
                  style={{ width: 120 }}
                  value={logType}
                  onChange={(t) => {
                    setLogType(t)
                    fetchLogs(logNode, t, logFilter)
                  }}
                  options={[
                    { value: 'access', label: '访问日志' },
                    { value: 'error', label: '错误日志' }
                  ]}
                />
              </Space>
              <Space size={6}>
                <span className="text-[12px] text-[#5f708a]">关键字过滤</span>
                <Input
                  style={{ width: 180 }}
                  value={logFilter}
                  onChange={(e) => setLogFilter(e.target.value)}
                  onPressEnter={() => fetchLogs(logNode, logType, logFilter)}
                />
              </Space>
              <Button
                type="primary"
                icon={<SearchOutlined />}
                loading={logLoading}
                onClick={() => fetchLogs(logNode, logType, logFilter)}
              >
                拉取日志
              </Button>
            </div>

            <SkylineCodeDiff
              title={`${logNode.name} · ${logType}.log`}
              content={logText || '暂无日志输出'}
              maxHeight={520}
            />
          </div>
        )}
      </Drawer>
    </div>
  )
}
