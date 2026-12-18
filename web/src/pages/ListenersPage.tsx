import React, { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  CloudDownloadOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  ThunderboltOutlined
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
  Switch,
  Table
} from 'antd'
import { api } from '../api/client'
import {
  InlineDotStatus,
  PoolHealthChip,
  ProtocolTag,
  SoftTag,
  formatForwardRule,
  getPoolHealthStats,
  resolveDisplayEndpointHost
} from '../components/skyline/CloudBadges'
import { BackendHealthBadge, WeightStepper } from '../components/skyline/WeightStepper'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { BackendServerItem, ListenerRouteItem, SSLCertificateItem, UpstreamPoolItem } from '../types'

export const ListenersPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const navigate = useNavigate()
  const { hasPerm } = useAuth()
  const canWrite = hasPerm('listener:write')
  const canDelete = hasPerm('listener:delete')
  const canManageNode = hasPerm('node:manage')
  const canManageCert = hasPerm('cert:manage')
  const canControlTraffic = hasPerm('pool:traffic')

  const { clusters, allClusters, refreshClusters } = useCluster()
  const [listeners, setListeners] = useState<ListenerRouteItem[]>([])
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [loading, setLoading] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)

  const [clusterTab, setClusterTab] = useState<'all' | number>('all')
  const [protoTab, setProtoTab] = useState<'all' | 'http' | 'https' | 'tcp'>('all')
  const [keyword, setKeyword] = useState('')
  const [inspectPoolId, setInspectPoolId] = useState<number | null>(null)

  // Create / Edit Drawer
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<ListenerRouteItem | null>(null)
  const [saving, setSaving] = useState(false)
  const [quickIssuing, setQuickIssuing] = useState(false)
  const [form] = Form.useForm()
  const watchClusterId = Form.useWatch('cluster_id', form)
  const watchProtocol = Form.useWatch('protocol', form) || 'http'

  const loadAll = async () => {
    setLoading(true)
    try {
      const [lRes, pRes] = await Promise.all([
        api.get<ListenerRouteItem[]>('/routing/listeners'),
        api.get<UpstreamPoolItem[]>('/routing/pools')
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

  useEffect(() => {
    loadAll()
  }, [])

  const allowedClusterIds = useMemo(() => new Set(clusters.map((c) => c.id)), [clusters])
  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )
  const poolMap = useMemo(() => Object.fromEntries(pools.map((p) => [p.id, p])), [pools])

  const scopedListeners = useMemo(
    () => listeners.filter((lr) => allowedClusterIds.has(lr.cluster_id)),
    [listeners, allowedClusterIds]
  )

  const stats = useMemo(() => {
    const total = scopedListeners.length
    const l7 = scopedListeners.filter((x) => x.protocol !== 'tcp').length
    const l4 = total - l7
    const enabledCount = scopedListeners.filter((x) => x.enabled).length
    const disabledCount = total - enabledCount

    let healthyMembers = 0
    let totalMembers = 0
    let abnormalListeners = 0
    let healthyListeners = 0
    const countedPoolIds = new Set<number>()

    scopedListeners.forEach((lr) => {
      const pool = lr.default_pool_id ? poolMap[lr.default_pool_id] : undefined
      const h = getPoolHealthStats(pool)
      if (pool && !countedPoolIds.has(pool.id)) {
        countedPoolIds.add(pool.id)
        healthyMembers += h.healthy
        totalMembers += h.total
      }
      if (h.total > 0 && h.healthy < h.total) {
        abnormalListeners += 1
      } else {
        healthyListeners += 1
      }
    })

    const vips = clusters
      .map((c) => (c.keepalived_enabled && c.vip_address ? c.vip_address : c.nodes[0]?.address || ''))
      .filter(Boolean)
    const allHoldersOnline = clusters.every(
      (c) => !c.keepalived_enabled || Boolean(c.vip_holder_node)
    )

    return {
      total,
      l7,
      l4,
      enabledCount,
      disabledCount,
      enablePct: total > 0 ? Math.round((enabledCount / total) * 100) : 100,
      healthyMembers,
      totalMembers,
      abnormalListeners,
      healthyListeners,
      vips,
      allHoldersOnline,
      httpCount: scopedListeners.filter((x) => x.protocol === 'http').length,
      httpsCount: scopedListeners.filter((x) => x.protocol === 'https').length,
      tcpCount: scopedListeners.filter((x) => x.protocol === 'tcp').length
    }
  }, [scopedListeners, poolMap, clusters])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return scopedListeners.filter((lr) => {
      if (clusterTab !== 'all' && lr.cluster_id !== clusterTab) return false
      if (protoTab !== 'all' && lr.protocol !== protoTab) return false
      if (!kw) return true
      const cl = clusterMap[lr.cluster_id]
      const pool = lr.default_pool_id ? poolMap[lr.default_pool_id] : undefined
      const host = resolveDisplayEndpointHost(lr.bind_address, cl?.vip_address, cl?.nodes[0]?.address)
      return (
        lr.name.toLowerCase().includes(kw) ||
        String(lr.bind_port).includes(kw) ||
        host.toLowerCase().includes(kw) ||
        (lr.domains || '').toLowerCase().includes(kw) ||
        (cl?.name || '').toLowerCase().includes(kw) ||
        (pool?.name || '').toLowerCase().includes(kw)
      )
    })
  }, [scopedListeners, clusterTab, protoTab, keyword, clusterMap, poolMap])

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

  const handleSyncAllClusters = async () => {
    const withNodes = allClusters.filter((c) => c.node_count > 0)
    if (withNodes.length === 0) {
      message.warning('暂无已接入节点的实例可同步')
      return
    }
    setSyncingAll(true)
    try {
      await Promise.all(withNodes.map((c) => api.post(`/clusters/${c.id}/sync-remote`)))
      message.success('已完成全部实例节点存量监听同步')
      await Promise.all([loadAll(), refreshClusters()])
    } finally {
      setSyncingAll(false)
    }
  }

  const openCreateDrawer = () => {
    const defaultCid = clusterTab !== 'all' ? clusterTab : clusters[0]?.id
    const cl = defaultCid ? clusterMap[defaultCid] : undefined
    const clPools = pools.filter((p) => p.cluster_id === defaultCid)
    setEditing(null)
    form.resetFields()
    form.setFieldsValue({
      cluster_id: defaultCid,
      protocol: 'http',
      bind_address: cl?.keepalived_enabled && cl?.vip_address ? cl.vip_address : '0.0.0.0',
      bind_port: 80,
      path_prefix: '/',
      default_pool_id: clPools[0]?.id,
      http2_enabled: true,
      websocket_enabled: false,
      ssl_redirect: false,
      proxy_protocol: false,
      rate_limit_rps: 0,
      enabled: true
    })
    setDrawerOpen(true)
  }

  const openEditDrawer = (lr: ListenerRouteItem) => {
    setEditing(lr)
    form.resetFields()
    form.setFieldsValue({
      cluster_id: lr.cluster_id,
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
    setDrawerOpen(true)
  }

  const handleSave = async (values: any) => {
    setSaving(true)
    try {
      if (editing) {
        const res = await api.put(`/routing/listeners/${editing.id}`, values)
        notifyApplyResult('监听器已更新并热加载生效', res.data?.apply_result)
      } else {
        const res = await api.post('/routing/listeners', values)
        notifyApplyResult('监听器已创建并热加载生效', res.data?.apply_result)
      }
      setDrawerOpen(false)
      await Promise.all([loadAll(), refreshClusters()])
    } finally {
      setSaving(false)
    }
  }

  const handleInlineQuickCert = async () => {
    const cid = form.getFieldValue('cluster_id')
    setQuickIssuing(true)
    try {
      const res = await api.post<SSLCertificateItem>('/certificates/quick-issue', {
        cluster_id: cid || null,
        auto_sync: Boolean(cid)
      })
      const cRes = await api.get<SSLCertificateItem[]>('/certificates')
      setCerts(cRes.data)
      form.setFieldsValue({ certificate_id: res.data.id })
      message.success(`已一键签发并分发证书：${res.data.name}`)
    } finally {
      setQuickIssuing(false)
    }
  }

  const handleToggle = async (lr: ListenerRouteItem) => {
    const res = await api.put(`/routing/listeners/${lr.id}`, { enabled: !lr.enabled })
    notifyApplyResult(
      lr.enabled ? '监听器已停用并热加载生效' : '监听器已启用并热加载生效',
      res.data?.apply_result
    )
    await loadAll()
  }

  const handleDelete = async (id: number) => {
    const res = await api.delete(`/routing/listeners/${id}`)
    notifyApplyResult('监听器已删除并热加载生效', res.data?.apply_result)
    await Promise.all([loadAll(), refreshClusters()])
  }

  const handleInlinePoolRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    message.success(`已向 ${srv.name} 下发实时调控指令`)
    await loadAll()
  }

  const inspectPool = inspectPoolId ? poolMap[inspectPoolId] || null : null

  const formPools = useMemo(
    () => pools.filter((p) => !watchClusterId || p.cluster_id === watchClusterId),
    [pools, watchClusterId]
  )

  return (
    <div className="space-y-3.5">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">监听管理</h1>
          <SoftTag tone="blue">共 {stats.total} 条规则</SoftTag>
        </div>
        <Space size={8}>
          {canManageNode && allClusters.some((c) => c.node_count > 0) && (
            <Button
              className="sky-btn-outline"
              icon={<CloudDownloadOutlined />}
              loading={syncingAll}
              onClick={handleSyncAllClusters}
            >
              同步节点存量监听
            </Button>
          )}
          {canWrite && clusters.length > 0 && (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreateDrawer}>
              创建监听
            </Button>
          )}
        </Space>
      </div>

      {/* Scheme A: 4 Clean KPI Cards */}
      <div className="alb-kpi-grid">
        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>全部监听器</span>
            <SoftTag tone="blue">{clusters.length} 个实例</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.total}
            <span className="text-[12px] font-normal text-[#86909c]">条规则</span>
          </div>
          <div className="alb-kpi-sub">
            <span>
              七层 HTTP/HTTPS <strong className="mono-num text-[#1d2129]">{stats.l7}</strong>
            </span>
            <span>
              四层 TCP <strong className="mono-num text-[#1d2129]">{stats.l4}</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>运行状态</span>
            <SoftTag tone={stats.disabledCount === 0 ? 'green' : 'amber'}>
              {stats.enablePct}% 启用
            </SoftTag>
          </div>
          <div className="alb-kpi-val mono-num text-[#009a29]">
            {stats.enabledCount}
            <span className="text-[12px] font-normal text-[#86909c]">/ {stats.total} 运行中</span>
          </div>
          <div className="alb-kpi-sub">
            <span>
              已停用 <strong className="mono-num text-[#1d2129]">{stats.disabledCount}</strong>
            </span>
            <span>
              启用率 <strong className="mono-num text-[#1d2129]">{stats.enablePct}%</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>关联后端健康率</span>
            <SoftTag tone={stats.abnormalListeners > 0 ? 'amber' : 'green'}>
              {stats.abnormalListeners > 0 ? '需关注' : '全部健康'}
            </SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.healthyMembers}
            <span className="text-[12px] font-normal text-[#86909c]">
              / {stats.totalMembers} 成员健康
            </span>
          </div>
          <div className="alb-kpi-sub">
            <span className={stats.abnormalListeners > 0 ? 'text-[#cb2634]' : ''}>
              异常监听 <strong className="mono-num">{stats.abnormalListeners}</strong> 条
            </span>
            <span>
              健康监听 <strong className="mono-num text-[#1d2129]">{stats.healthyListeners}</strong> 条
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>暴露服务入口 (VIP)</span>
            <SoftTag tone="slate">
              {clusters.some((c) => c.keepalived_enabled) ? 'Keepalived HA' : '节点直连'}
            </SoftTag>
          </div>
          <div
            className="alb-kpi-val mono-num flex-wrap"
            style={{ fontSize: 13, lineHeight: 1.45, paddingTop: 2, gap: '4px 8px' }}
            title={stats.vips.join(' · ')}
          >
            {stats.vips.length > 0 ? (
              stats.vips.slice(0, 2).map((ip, idx) => (
                <span key={ip} className="whitespace-nowrap">
                  {idx > 0 && <span className="mr-2 text-[#c9cdd4]">/</span>}
                  {ip}
                </span>
              ))
            ) : (
              <span>暂无入口</span>
            )}
          </div>
          <div className="alb-kpi-sub">
            <span>
              {stats.vips.length > 2
                ? `共 ${stats.vips.length} 个服务地址`
                : stats.allHoldersOnline
                ? '主节点均在线承载'
                : '存在未挂载 VIP 的实例'}
            </span>
          </div>
        </div>
      </div>

      {/* Main Panel: Segmented Filter Toolbar + Clean Data-Flow Table */}
      <div className="sky-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f6] px-4 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${clusterTab === 'all' ? 'active' : ''}`}
                onClick={() => setClusterTab('all')}
              >
                全部实例 ({stats.total})
              </button>
              {clusters.map((cl) => {
                const cnt = scopedListeners.filter((x) => x.cluster_id === cl.id).length
                return (
                  <button
                    key={cl.id}
                    type="button"
                    className={`alb-seg-btn ${clusterTab === cl.id ? 'active' : ''}`}
                    onClick={() => setClusterTab(cl.id)}
                  >
                    {cl.name} ({cnt})
                  </button>
                )
              })}
            </div>

            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'all' ? 'active' : ''}`}
                onClick={() => setProtoTab('all')}
              >
                全部协议
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'http' ? 'active' : ''}`}
                onClick={() => setProtoTab('http')}
              >
                HTTP ({stats.httpCount})
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'https' ? 'active' : ''}`}
                onClick={() => setProtoTab('https')}
              >
                HTTPS ({stats.httpsCount})
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'tcp' ? 'active' : ''}`}
                onClick={() => setProtoTab('tcp')}
              >
                TCP ({stats.tcpCount})
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Input
              size="middle"
              style={{ width: 200 }}
              prefix={<SearchOutlined style={{ color: '#86909c' }} />}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              allowClear
            />
            <Button
              size="middle"
              icon={<ReloadOutlined spin={loading} />}
              onClick={loadAll}
              title="刷新"
            />
          </div>
        </div>

        <Table<ListenerRouteItem>
          rowKey="id"
          loading={loading}
          scroll={{ x: 'max-content' }}
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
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
                const cl = clusterMap[r.cluster_id]
                const host = resolveDisplayEndpointHost(
                  r.bind_address,
                  cl?.keepalived_enabled ? cl.vip_address : undefined,
                  cl?.nodes[0]?.address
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
              title: '所属实例',
              dataIndex: 'cluster_id',
              width: 96,
              render: (cid: number) => {
                const cl = clusterMap[cid]
                if (!cl) return <span className="text-[#86909c]">-</span>
                return (
                  <div className="leading-tight whitespace-nowrap">
                    <Link
                      to={`/load-balancers/${cid}?tab=listeners`}
                      className="font-medium text-[#0064c8] hover:underline"
                    >
                      {cl.name}
                    </Link>
                    <div className="mt-0.5 text-[10.5px] text-[#86909c]">
                      {cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}
                    </div>
                  </div>
                )
              }
            },
            {
              title: '转发规则',
              width: 118,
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
              title: '目标后端组',
              dataIndex: 'default_pool_id',
              width: 192,
              render: (pid: number | null) => {
                const pool = pid ? poolMap[pid] : undefined
                if (!pool) return <span className="text-[#86909c]">未关联</span>
                const h = getPoolHealthStats(pool)
                return (
                  <PoolHealthChip
                    poolName={pool.name}
                    healthy={h.healthy}
                    total={h.total}
                    onClick={() => setInspectPoolId(pool.id)}
                  />
                )
              }
            },
            {
              title: '状态',
              width: 78,
              render: (_, r) => <InlineDotStatus active={r.enabled} />
            },
            {
              title: '操作',
              width: 132,
              align: 'right',
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  {canWrite && (
                    <>
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0 }}
                        onClick={() => openEditDrawer(r)}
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
          ]}
        />
      </div>

      {/* Create / Edit Listener Drawer */}
      <Drawer
        title={editing ? `编辑监听器：${editing.name}` : '创建监听规则'}
        width={520}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => form.submit()}>
              {editing ? '保存并热加载' : '确认创建并热加载'}
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleSave}>
          <Form.Item label="所属负载均衡实例" name="cluster_id" rules={[{ required: true }]}>
            <Select
              disabled={Boolean(editing)}
              onChange={(cid) => {
                const cl = clusterMap[cid]
                const clPools = pools.filter((p) => p.cluster_id === cid)
                form.setFieldsValue({
                  bind_address: cl?.keepalived_enabled && cl?.vip_address ? cl.vip_address : '0.0.0.0',
                  default_pool_id: clPools[0]?.id
                })
              }}
              options={clusters.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.detected_engine_version || (c.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}${
                  c.vip_address ? ` · ${c.vip_address}` : ''
                })`
              }))}
            />
          </Form.Item>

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

          <Form.Item label="目标后端服务器组" name="default_pool_id">
            <Select
              allowClear
              options={formPools.map((p) => ({
                value: p.id,
                label: `${p.name} (${p.protocol.toUpperCase()} · ${p.servers.length} 成员)`
              }))}
            />
          </Form.Item>

          {watchProtocol !== 'tcp' && (
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="匹配域名 (Host)" name="domains">
                <Input className="mono-num" />
              </Form.Item>
              <Form.Item label="路径前缀" name="path_prefix">
                <Input className="mono-num" />
              </Form.Item>
            </div>
          )}

          {watchProtocol === 'https' && (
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
                      onClick={handleInlineQuickCert}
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
            <Form.Item label="限流速率 (RPS，0 为不限)" name="rate_limit_rps">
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
            {watchProtocol === 'https' && (
              <Form.Item
                label="启用 HTTP/2"
                name="http2_enabled"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            {watchProtocol === 'http' && (
              <Form.Item
                label="强制跳转 HTTPS"
                name="ssl_redirect"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            {watchProtocol !== 'tcp' && (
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

      {/* In-Place Backend Pool Inspection & Live Traffic Control Drawer */}
      <Drawer
        title={
          inspectPool ? (
            <div className="flex items-center gap-2">
              <span>后端组排障与实时调度：</span>
              <span className="mono-num font-semibold text-[#1d2129]">{inspectPool.name}</span>
              <ProtocolTag protocol={inspectPool.protocol} />
            </div>
          ) : (
            '后端组排障与实时调度'
          )
        }
        width={760}
        open={inspectPool !== null}
        onClose={() => setInspectPoolId(null)}
        extra={
          inspectPool && (
            <Button
              size="small"
              className="sky-btn-outline"
              onClick={() => {
                const cid = inspectPool.cluster_id
                setInspectPoolId(null)
                navigate(`/load-balancers/${cid}?tab=pools`)
              }}
            >
              进入实例服务器组
            </Button>
          )
        }
      >
        {inspectPool && (
          <Table<BackendServerItem>
            rowKey="id"
            pagination={false}
            dataSource={inspectPool.servers}
            columns={[
              {
                title: '后端成员',
                dataIndex: 'name',
                render: (v: string, r) => (
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-[#1d2129]">{v}</span>
                    {r.is_backup && <SoftTag tone="amber">热备</SoftTag>}
                  </div>
                )
              },
              {
                title: '业务地址',
                render: (_, r) => (
                  <span className="mono-num text-[12px] text-[#4e5969]">
                    {r.address}:{r.port}
                  </span>
                )
              },
              {
                title: '健康状态',
                render: (_, r) => <BackendHealthBadge server={r} />
              },
              {
                title: '耗时',
                width: 72,
                render: (_, r) => (
                  <span className="mono-num text-[12px] text-[#647084]">
                    {r.check_duration_ms}ms
                  </span>
                )
              },
              {
                title: '权重',
                width: 124,
                render: (_, r) =>
                  canControlTraffic ? (
                    <WeightStepper
                      value={r.weight}
                      onCommit={(next) => handleInlinePoolRuntime(r, { weight: next })}
                    />
                  ) : (
                    <span className="mono-num">{r.weight}</span>
                  )
              },
              ...(canControlTraffic
                ? [
                    {
                      title: '实时调控',
                      width: 152,
                      align: 'right' as const,
                      render: (_: any, r: BackendServerItem) => (
                        <Space size={6}>
                          <Button
                            size="small"
                            disabled={r.state === 'ready'}
                            onClick={() => handleInlinePoolRuntime(r, { state: 'ready' })}
                          >
                            上线
                          </Button>
                          <Popconfirm
                            title="确认切换该成员进入平滑排空？"
                            onConfirm={() => handleInlinePoolRuntime(r, { state: 'drain' })}
                          >
                            <Button size="small" disabled={r.state === 'drain'}>
                              排空
                            </Button>
                          </Popconfirm>
                          <Popconfirm
                            title="确认将该成员摘流维护？"
                            onConfirm={() => handleInlinePoolRuntime(r, { state: 'maint' })}
                          >
                            <Button size="small" danger disabled={r.state === 'maint'}>
                              摘流
                            </Button>
                          </Popconfirm>
                        </Space>
                      )
                    }
                  ]
                : [])
            ]}
          />
        )}
      </Drawer>
    </div>
  )
}
