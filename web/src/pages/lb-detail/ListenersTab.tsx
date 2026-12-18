import React, { useEffect, useMemo, useState } from 'react'
import { CloudDownloadOutlined, PlusOutlined, ThunderboltOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Steps,
  Switch,
  Table
} from 'antd'
import { api } from '../../api/client'
import {
  InlineDotStatus,
  PoolHealthChip,
  ProtocolTag,
  SoftTag,
  formatForwardRule,
  getPoolHealthStats,
  resolveDisplayEndpointHost
} from '../../components/skyline/CloudBadges'
import {
  SkylineTableToolbar,
  type ActiveFilterItem
} from '../../components/skyline/SkylineTableToolbar'
import type { ListenerRouteItem, SSLCertificateItem, UpstreamPoolItem } from '../../types'

interface ListenersTabProps {
  clusterId: number
  canWrite: boolean
  canDelete: boolean
  canManageCert: boolean
  canManageNode: boolean
  hasNodes?: boolean
  defaultBindAddress?: string
  syncTick?: number
  onSyncRemote?: () => Promise<void>
  syncingRemote?: boolean
  onChanged?: () => Promise<void>
}

export const ListenersTab: React.FC<ListenersTabProps> = ({
  clusterId,
  canWrite,
  canDelete,
  canManageCert,
  canManageNode,
  hasNodes,
  defaultBindAddress,
  syncTick,
  onSyncRemote,
  syncingRemote,
  onChanged
}) => {
  const { message } = AntdApp.useApp()
  const [listeners, setListeners] = useState<ListenerRouteItem[]>([])
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [loading, setLoading] = useState(false)
  const [filters, setFilters] = useState<ActiveFilterItem[]>([])

  const [wizOpen, setWizOpen] = useState(false)
  const [wizStep, setWizStep] = useState(0)
  const [wizSaving, setWizSaving] = useState(false)
  const [wizForm] = Form.useForm()
  const wizProtocol = Form.useWatch('protocol', wizForm) || 'http'
  const wizValues = Form.useWatch([], wizForm) || {}

  const [editDrawerOpen, setEditDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<ListenerRouteItem | null>(null)
  const [editForm] = Form.useForm()
  const editProtocol = Form.useWatch('protocol', editForm) || 'http'

  const loadData = async () => {
    setLoading(true)
    try {
      const [lRes, pRes] = await Promise.all([
        api.get<ListenerRouteItem[]>('/routing/listeners', { params: { cluster_id: clusterId } }),
        api.get<UpstreamPoolItem[]>('/routing/pools', { params: { cluster_id: clusterId } })
      ])
      setListeners(lRes.data)
      setPools(pRes.data)
      api
        .get<SSLCertificateItem[]>('/certificates')
        .then((cRes) => setCerts(cRes.data))
        .catch(() => {})
    } finally {
      setLoading(false)
    }
  }

  const [quickIssuing, setQuickIssuing] = useState(false)

  useEffect(() => {
    loadData()
  }, [clusterId, syncTick])

  const handleInlineQuickCert = async (targetForm: any) => {
    setQuickIssuing(true)
    try {
      const res = await api.post<SSLCertificateItem>('/certificates/quick-issue', {
        cluster_id: clusterId,
        auto_sync: true
      })
      const cRes = await api.get<SSLCertificateItem[]>('/certificates')
      setCerts(cRes.data)
      targetForm.setFieldsValue({ certificate_id: res.data.id })
      message.success(`已一键签发并分发证书：${res.data.name}`)
    } finally {
      setQuickIssuing(false)
    }
  }

  const poolMap = useMemo(() => Object.fromEntries(pools.map((p) => [p.id, p])), [pools])
  const poolNameMap = useMemo(() => Object.fromEntries(pools.map((p) => [p.id, p.name])), [pools])

  const filtered = useMemo(
    () =>
      listeners.filter((lr) =>
        filters.every((f) => {
          const v = f.value.toLowerCase()
          if (f.key === 'name') return lr.name.toLowerCase().includes(v)
          if (f.key === 'protocol') return lr.protocol === f.value
          if (f.key === 'port') return String(lr.bind_port).includes(v)
          if (f.key === 'domain') return (lr.domains || '').toLowerCase().includes(v)
          return true
        })
      ),
    [listeners, filters]
  )

  const openCreateWizard = () => {
    setWizStep(0)
    wizForm.resetFields()
    wizForm.setFieldsValue({
      protocol: 'http',
      bind_address: defaultBindAddress || '0.0.0.0',
      bind_port: 80,
      path_prefix: '/',
      default_pool_id: pools[0]?.id,
      http2_enabled: true,
      websocket_enabled: false,
      ssl_redirect: false,
      proxy_protocol: false,
      rate_limit_rps: 0,
      enabled: true
    })
    setWizOpen(true)
  }

  const notifyApplyResult = (fallbackOk: string, applyRes?: any) => {
    if (!applyRes) {
      message.success(fallbackOk)
      return
    }
    if (applyRes.applied) {
      message.success(applyRes.message || fallbackOk)
    } else if (applyRes.status === 'failed') {
      message.error(applyRes.message || '节点热加载失败')
    } else {
      message.info(applyRes.message || fallbackOk)
    }
  }

  const handleWizardSubmit = async () => {
    const values = await wizForm.validateFields()
    setWizSaving(true)
    try {
      const res = await api.post('/routing/listeners', { ...values, cluster_id: clusterId })
      notifyApplyResult('监听器已创建并热加载生效', res.data?.apply_result)
      setWizOpen(false)
      await loadData()
      if (onChanged) await onChanged()
    } finally {
      setWizSaving(false)
    }
  }

  const openEdit = (lr: ListenerRouteItem) => {
    setEditing(lr)
    editForm.setFieldsValue({
      name: lr.name,
      protocol: lr.protocol,
      bind_address: lr.bind_address,
      bind_port: lr.bind_port,
      domains: lr.domains,
      path_prefix: lr.path_prefix,
      default_pool_id: lr.default_pool_id,
      certificate_id: lr.certificate_id,
      ssl_redirect: lr.ssl_redirect,
      http2_enabled: lr.http2_enabled,
      websocket_enabled: lr.websocket_enabled,
      proxy_protocol: lr.proxy_protocol,
      rate_limit_rps: lr.rate_limit_rps,
      ip_whitelist: lr.ip_whitelist,
      ip_blacklist: lr.ip_blacklist,
      enabled: lr.enabled
    })
    setEditDrawerOpen(true)
  }

  const handleEditSubmit = async (values: any) => {
    if (!editing) return
    const res = await api.put(`/routing/listeners/${editing.id}`, values)
    notifyApplyResult('监听器已更新并热加载生效', res.data?.apply_result)
    setEditDrawerOpen(false)
    await loadData()
    if (onChanged) await onChanged()
  }

  const handleToggle = async (lr: ListenerRouteItem) => {
    const res = await api.put(`/routing/listeners/${lr.id}`, { enabled: !lr.enabled })
    notifyApplyResult(
      lr.enabled ? '监听器已停用并热加载生效' : '监听器已启用并热加载生效',
      res.data?.apply_result
    )
    await loadData()
  }

  const handleDelete = async (id: number) => {
    const res = await api.delete(`/routing/listeners/${id}`)
    notifyApplyResult('监听器已删除并热加载生效', res.data?.apply_result)
    await loadData()
    if (onChanged) await onChanged()
  }

  const showActionCol = canWrite || canDelete

  return (
    <div className="border border-[#e3e9ef]">
      <SkylineTableToolbar
        leftActions={
          <>
            {canWrite && (
              <Button type="primary" icon={<PlusOutlined />} onClick={openCreateWizard}>
                创建监听
              </Button>
            )}
            {canManageNode && hasNodes && onSyncRemote && (
              <Button
                className="sky-btn-outline"
                icon={<CloudDownloadOutlined />}
                loading={syncingRemote}
                onClick={onSyncRemote}
              >
                同步节点存量监听
              </Button>
            )}
          </>
        }
        filterFields={[
          { key: 'name', label: '监听名称' },
          {
            key: 'protocol',
            label: '协议',
            options: [
              { value: 'http', label: 'HTTP' },
              { value: 'https', label: 'HTTPS' },
              { value: 'tcp', label: 'TCP' }
            ]
          },
          { key: 'port', label: '端口号' },
          { key: 'domain', label: '域名' }
        ]}
        activeFilters={filters}
        onAddFilter={(item) => setFilters((p) => [...p.filter((x) => x.key !== item.key), item])}
        onRemoveFilter={(k) => setFilters((p) => p.filter((x) => x.key !== k))}
        onClearFilters={() => setFilters([])}
        onRefresh={loadData}
        refreshing={loading}
      />

      <Table<ListenerRouteItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={filtered}
        columns={[
          {
            title: '监听名称',
            dataIndex: 'name',
            ellipsis: true,
            render: (v: string) => <span className="font-semibold text-[#1d2129]">{v}</span>
          },
          {
            title: '协议与监听端口',
            width: 212,
            render: (_, r) => {
              const host = resolveDisplayEndpointHost(
                r.bind_address,
                defaultBindAddress && defaultBindAddress !== '0.0.0.0'
                  ? defaultBindAddress
                  : undefined
              )
              return (
                <div className="flex items-center gap-1.5 whitespace-nowrap">
                  <ProtocolTag protocol={r.protocol} />
                  <span className="mono-num text-[12.5px] font-bold text-[#1d2129]">
                    :{r.bind_port}
                  </span>
                  <span className="mono-num text-[11px] text-[#86909c]">{host}</span>
                </div>
              )
            }
          },
          {
            title: '转发规则',
            width: 124,
            ellipsis: true,
            render: (_, r) => {
              const rule = formatForwardRule(r.protocol, r.domains, r.path_prefix)
              return (
                <span
                  className={`text-[12px] ${
                    rule.isCustom ? 'mono-num font-medium text-[#1d2129]' : 'text-[#86909c]'
                  }`}
                >
                  {rule.text}
                </span>
              )
            }
          },
          {
            title: '转发至服务器组',
            dataIndex: 'default_pool_id',
            width: 192,
            render: (pid: number | null) => {
              const pool = pid ? poolMap[pid] : undefined
              if (!pool) return <span className="text-[#86909c]">未关联</span>
              const h = getPoolHealthStats(pool)
              return <PoolHealthChip poolName={pool.name} healthy={h.healthy} total={h.total} />
            }
          },
          {
            title: '附加策略',
            width: 112,
            render: (_, r) => (
              <Space size={4} wrap>
                {r.http2_enabled && r.protocol === 'https' && <SoftTag tone="green">HTTP/2</SoftTag>}
                {r.websocket_enabled && <SoftTag tone="blue">WebSocket</SoftTag>}
                {r.rate_limit_rps > 0 && <SoftTag tone="amber">{r.rate_limit_rps} rps</SoftTag>}
                {r.ip_whitelist && <SoftTag tone="purple">白名单</SoftTag>}
                {r.ip_blacklist && <SoftTag tone="red">黑名单</SoftTag>}
                {!r.websocket_enabled &&
                  r.rate_limit_rps === 0 &&
                  !r.ip_whitelist &&
                  !r.ip_blacklist &&
                  !(r.http2_enabled && r.protocol === 'https') && (
                    <span className="text-[12px] text-[#86909c]">默认转发</span>
                  )}
              </Space>
            )
          },
          {
            title: '状态',
            width: 78,
            render: (_, r) => <InlineDotStatus active={r.enabled} />
          },
          ...(showActionCol
            ? [
                {
                  title: '操作',
                  width: 132,
                  align: 'right' as const,
                  render: (_: any, r: ListenerRouteItem) => (
                    <div className="whitespace-nowrap">
                      {canWrite && (
                        <>
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={() => openEdit(r)}
                          >
                            编辑
                          </Button>
                          <span className="ali-sep">|</span>
                          <Popconfirm
                            title={r.enabled ? '确认停用此监听器并热加载生效？' : '确认启用此监听器？'}
                            onConfirm={() => handleToggle(r)}
                          >
                            <Button
                              type="link"
                              size="small"
                              style={{ padding: 0, color: '#4e5969' }}
                            >
                              {r.enabled ? '停用' : '启用'}
                            </Button>
                          </Popconfirm>
                        </>
                      )}
                      {canWrite && canDelete && <span className="ali-sep">|</span>}
                      {canDelete && (
                        <Popconfirm title="确认删除此监听器？" onConfirm={() => handleDelete(r.id)}>
                          <Button type="link" size="small" danger style={{ padding: 0 }}>
                            删除
                          </Button>
                        </Popconfirm>
                      )}
                    </div>
                  )
                }
              ]
            : [])
        ]}
      />

      {/* Aliyun-style 3-Step Create Listener Wizard */}
      <Modal
        title="创建监听向导"
        width={660}
        open={wizOpen}
        onCancel={() => setWizOpen(false)}
        footer={
          <div className="flex items-center justify-between">
            <Button onClick={() => setWizOpen(false)}>取消</Button>
            <Space>
              {wizStep > 0 && <Button onClick={() => setWizStep((s) => s - 1)}>上一步</Button>}
              {wizStep < 2 ? (
                <Button
                  type="primary"
                  onClick={async () => {
                    if (wizStep === 0) {
                      await wizForm.validateFields([
                        'name',
                        'protocol',
                        'bind_address',
                        'bind_port'
                      ])
                    }
                    setWizStep((s) => s + 1)
                  }}
                >
                  下一步
                </Button>
              ) : (
                <Button type="primary" loading={wizSaving} onClick={handleWizardSubmit}>
                  确认创建并生效
                </Button>
              )}
            </Space>
          </div>
        }
      >
        <div className="mb-5 pt-2">
          <Steps
            size="small"
            current={wizStep}
            items={[
              { title: '协议与监听端口' },
              { title: '关联服务器组与策略' },
              { title: '配置审核' }
            ]}
          />
        </div>

        <Form form={wizForm} layout="vertical">
          <div style={{ display: wizStep === 0 ? 'block' : 'none' }}>
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="监听名称" name="name" rules={[{ required: true }]}>
                <Input />
              </Form.Item>
              <Form.Item label="监听协议" name="protocol" rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: 'http', label: 'HTTP' },
                    { value: 'https', label: 'HTTPS' },
                    { value: 'tcp', label: 'TCP（四层）' }
                  ]}
                />
              </Form.Item>
              <Form.Item label="绑定地址" name="bind_address" rules={[{ required: true }]}>
                <Input className="mono-num" />
              </Form.Item>
              <Form.Item label="监听端口" name="bind_port" rules={[{ required: true }]}>
                <InputNumber min={1} max={65535} style={{ width: '100%' }} />
              </Form.Item>
            </div>
            {wizProtocol === 'https' && (
              <Form.Item
                label={
                  <div className="flex w-full items-center justify-between gap-3">
                    <span>SSL 证书</span>
                    {canManageCert && (
                      <Button
                        type="link"
                        size="small"
                        icon={<ThunderboltOutlined />}
                        loading={quickIssuing}
                        style={{ padding: 0, height: 'auto' }}
                        onClick={() => handleInlineQuickCert(wizForm)}
                      >
                        一键自动签发并绑定
                      </Button>
                    )}
                  </div>
                }
                name="certificate_id"
              >
                <Select
                  allowClear
                  options={certs.map((c) => ({ value: c.id, label: `${c.name} (${c.domains})` }))}
                />
              </Form.Item>
            )}
          </div>

          <div style={{ display: wizStep === 1 ? 'block' : 'none' }}>
            <Form.Item label="默认转发后端服务器组" name="default_pool_id">
              <Select
                allowClear
                options={pools.map((p) => ({
                  value: p.id,
                  label: `${p.name} (${p.protocol.toUpperCase()} · ${p.servers.length} 成员)`
                }))}
              />
            </Form.Item>
            {wizProtocol !== 'tcp' && (
              <div className="grid grid-cols-2 gap-x-4">
                <Form.Item label="匹配域名 (Host)" name="domains">
                  <Input className="mono-num" />
                </Form.Item>
                <Form.Item label="匹配路径前缀" name="path_prefix">
                  <Input className="mono-num" />
                </Form.Item>
              </div>
            )}
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="限流速率 (RPS，0 为不限)" name="rate_limit_rps">
                <InputNumber min={0} max={1000000} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item label="IP 白名单" name="ip_whitelist">
                <Input className="mono-num" />
              </Form.Item>
            </div>
            <div className="grid grid-cols-3 gap-2 border-t border-[#eff4f9] pt-3">
              {wizProtocol === 'https' && (
                <Form.Item label="HTTP/2" name="http2_enabled" valuePropName="checked">
                  <Switch size="small" />
                </Form.Item>
              )}
              {wizProtocol !== 'tcp' && (
                <Form.Item label="WebSocket" name="websocket_enabled" valuePropName="checked">
                  <Switch size="small" />
                </Form.Item>
              )}
              <Form.Item label="Proxy Protocol" name="proxy_protocol" valuePropName="checked">
                <Switch size="small" />
              </Form.Item>
            </div>
          </div>

          <div style={{ display: wizStep === 2 ? 'block' : 'none' }}>
            <div className="divide-y divide-[#eff4f9] rounded-[4px] border border-[#e3e9ef]">
              <div className="grid grid-cols-2 px-4 py-2.5 text-[12px]">
                <span className="text-[#5f708a]">监听名称</span>
                <span className="mono-num font-medium">{wizValues.name || '-'}</span>
              </div>
              <div className="grid grid-cols-2 px-4 py-2.5 text-[12px]">
                <span className="text-[#5f708a]">协议与端点</span>
                <span className="mono-num text-[#0068ff]">
                  {(wizValues.protocol || 'http').toUpperCase()} {wizValues.bind_address || '0.0.0.0'}:
                  {wizValues.bind_port || 80}
                </span>
              </div>
              <div className="grid grid-cols-2 px-4 py-2.5 text-[12px]">
                <span className="text-[#5f708a]">目标服务器组</span>
                <span className="mono-num">
                  {wizValues.default_pool_id
                    ? poolNameMap[wizValues.default_pool_id] || wizValues.default_pool_id
                    : '暂未绑定'}
                </span>
              </div>
              <div className="grid grid-cols-2 px-4 py-2.5 text-[12px]">
                <span className="text-[#5f708a]">域名与路径</span>
                <span className="mono-num">
                  {wizValues.domains || '*'} {wizProtocol !== 'tcp' ? wizValues.path_prefix || '/' : ''}
                </span>
              </div>
            </div>
          </div>
        </Form>
      </Modal>

      {/* Edit Listener Drawer (Zero Raw Directives, Clean Bottom Footer) */}
      <Drawer
        title={editing ? `修改监听器：${editing.name}` : '修改监听器'}
        width={520}
        open={editDrawerOpen}
        onClose={() => setEditDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setEditDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => editForm.submit()}>
              保存并热加载
            </Button>
          </Space>
        }
      >
        <Form form={editForm} layout="vertical" onFinish={handleEditSubmit}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="监听名称" name="name" rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item label="协议" name="protocol" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'http', label: 'HTTP' },
                  { value: 'https', label: 'HTTPS' },
                  { value: 'tcp', label: 'TCP（四层）' }
                ]}
              />
            </Form.Item>
            <Form.Item label="绑定地址" name="bind_address" rules={[{ required: true }]}>
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="监听端口" name="bind_port" rules={[{ required: true }]}>
              <InputNumber min={1} max={65535} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <Form.Item label="目标后端服务器组" name="default_pool_id">
            <Select
              allowClear
              options={pools.map((p) => ({ value: p.id, label: `${p.name} (${p.protocol.toUpperCase()})` }))}
            />
          </Form.Item>

          {editProtocol !== 'tcp' && (
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="匹配域名" name="domains">
                <Input className="mono-num" />
              </Form.Item>
              <Form.Item label="路径前缀" name="path_prefix">
                <Input className="mono-num" />
              </Form.Item>
            </div>
          )}

          {editProtocol === 'https' && (
            <Form.Item
              label={
                <div className="flex w-full items-center justify-between gap-3">
                  <span>绑定 SSL 证书</span>
                  {canManageCert && (
                    <Button
                      type="link"
                      size="small"
                      icon={<ThunderboltOutlined />}
                      loading={quickIssuing}
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => handleInlineQuickCert(editForm)}
                    >
                      一键自动签发并绑定
                    </Button>
                  )}
                </div>
              }
              name="certificate_id"
            >
              <Select
                allowClear
                options={certs.map((c) => ({ value: c.id, label: `${c.name} (${c.domains})` }))}
              />
            </Form.Item>
          )}

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="限流速率 (RPS)" name="rate_limit_rps">
              <InputNumber min={0} max={1000000} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="IP 白名单" name="ip_whitelist">
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="IP 黑名单" name="ip_blacklist">
              <Input className="mono-num" />
            </Form.Item>
          </div>

          <div className="grid grid-cols-2 gap-y-2 border-t border-[#eff4f9] pt-3">
            {editProtocol === 'https' && (
              <Form.Item
                label="启用 HTTP/2"
                name="http2_enabled"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            {editProtocol === 'http' && (
              <Form.Item
                label="强制跳转 HTTPS"
                name="ssl_redirect"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            {editProtocol !== 'tcp' && (
              <Form.Item
                label="支持 WebSocket"
                name="websocket_enabled"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            <Form.Item
              label="启用 Proxy Protocol"
              name="proxy_protocol"
              valuePropName="checked"
              style={{ marginBottom: 0 }}
            >
              <Switch size="small" />
            </Form.Item>
          </div>
        </Form>
      </Drawer>
    </div>
  )
}
