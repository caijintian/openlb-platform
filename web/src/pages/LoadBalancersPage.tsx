import React, { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  CloudDownloadOutlined,
  DownOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SearchOutlined
} from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Dropdown,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table
} from 'antd'
import type { MenuProps } from 'antd'
import { api } from '../api/client'
import { SoftTag } from '../components/skyline/CloudBadges'
import { SparklineSvg } from '../components/skyline/TrafficCharts'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { InstanceMetricBrief, LBClusterItem, PortMetricsResponse } from '../types'

export const LoadBalancersPage: React.FC = () => {
  const { message, modal } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { hasPerm } = useAuth()
  const canCreateLB = hasPerm('lb:create')
  const canDeleteLB = hasPerm('lb:delete')
  const canManageNode = hasPerm('node:manage')

  const {
    allClusters,
    clusters,
    groups,
    groupFilter,
    setGroupFilter,
    loading,
    refreshClusters
  } = useCluster()

  const [engineTab, setEngineTab] = useState<'all' | 'haproxy' | 'nginx'>('all')
  const [searchKeyword, setSearchKeyword] = useState('')
  const [probingId, setProbingId] = useState<number | null>(null)
  const [batchProbing, setBatchProbing] = useState(false)
  const [instMetrics, setInstMetrics] = useState<Record<string, InstanceMetricBrief>>({})

  const [createOpen, setCreateOpen] = useState(false)
  const [createForm] = Form.useForm()
  const [creating, setCreating] = useState(false)

  const [editCluster, setEditCluster] = useState<LBClusterItem | null>(null)
  const [editForm] = Form.useForm()

  const loadInstanceMetrics = async () => {
    try {
      const res = await api.get<PortMetricsResponse>('/metrics/ports', { params: { range: '1h' } })
      setInstMetrics(res.data.instances || {})
    } catch {
      // ignore transient telemetry load errors
    }
  }

  useEffect(() => {
    loadInstanceMetrics()
  }, [allClusters.length])

  useEffect(() => {
    if (searchParams.get('create') === '1' && canCreateLB) {
      createForm.resetFields()
      setCreateOpen(true)
      setSearchParams({}, { replace: true })
    }
  }, [searchParams, canCreateLB, createForm, setSearchParams])

  const lbStats = useMemo(() => {
    const total = clusters.length
    const hapCount = clusters.filter((c) => c.engine === 'haproxy').length
    const ngxCount = clusters.filter((c) => c.engine === 'nginx').length
    const totalNodes = clusters.reduce((s, c) => s + c.node_count, 0)
    const onlineNodes = clusters.reduce((s, c) => s + c.online_node_count, 0)
    const totalListeners = clusters.reduce((s, c) => s + c.listener_count, 0)
    const totalPools = clusters.reduce((s, c) => s + c.pool_count, 0)
    const haCount = clusters.filter((c) => c.keepalived_enabled && c.vip_address).length
    const failoverCount = clusters.filter((c) => c.vip_failover_active).length
    let totalIn = 0
    let totalOut = 0
    let totalConns = 0
    clusters.forEach((c) => {
      const m = instMetrics[String(c.id)]
      if (m) {
        totalIn += m.in_mbps || 0
        totalOut += m.out_mbps || 0
        totalConns += m.active_conns || 0
      } else {
        totalConns += c.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
      }
    })
    return {
      total,
      hapCount,
      ngxCount,
      totalNodes,
      onlineNodes,
      totalListeners,
      totalPools,
      haCount,
      failoverCount,
      totalIn,
      totalOut,
      totalConns
    }
  }, [clusters, instMetrics])

  const filteredClusters = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase()
    return clusters.filter((cl) => {
      if (engineTab !== 'all' && cl.engine !== engineTab) return false
      if (!kw) return true
      return (
        cl.name.toLowerCase().includes(kw) ||
        (cl.vip_address || '').toLowerCase().includes(kw) ||
        (cl.environment || '').toLowerCase().includes(kw) ||
        (cl.detected_engine_version || '').toLowerCase().includes(kw) ||
        cl.engine.toLowerCase().includes(kw)
      )
    })
  }, [clusters, engineTab, searchKeyword])

  const handleRefreshAll = async () => {
    await Promise.all([refreshClusters(), loadInstanceMetrics()])
  }

  const handleProbe = async (id: number) => {
    setProbingId(id)
    try {
      await api.post(`/clusters/${id}/probe`)
      message.success('实例节点巡检完成')
      await handleRefreshAll()
    } finally {
      setProbingId(null)
    }
  }

  const handleBatchProbe = async () => {
    if (filteredClusters.length === 0) return
    setBatchProbing(true)
    try {
      await Promise.all(filteredClusters.map((c) => api.post(`/clusters/${c.id}/probe`)))
      message.success(`已完成 ${filteredClusters.length} 个实例巡检`)
      await handleRefreshAll()
    } finally {
      setBatchProbing(false)
    }
  }

  const handleDelete = (cl: LBClusterItem) => {
    modal.confirm({
      title: `确认删除负载均衡实例 ${cl.name}？`,
      content: '删除后将同步移除平台内关联的节点、监听规则与服务器组记录。',
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.delete(`/clusters/${cl.id}`)
        message.success('实例已删除')
        await handleRefreshAll()
      }
    })
  }

  const handleCreateFinish = async () => {
    const values = await createForm.validateFields()
    setCreating(true)
    try {
      const res = await api.post<LBClusterItem>('/clusters', {
        ...values,
        environment: (values.environment || '').trim()
      })
      message.success('负载均衡实例已创建，请接入节点以自动识别 VIP 与存量监听')
      setCreateOpen(false)
      createForm.resetFields()
      await handleRefreshAll()
      navigate(`/load-balancers/${res.data.id}?tab=nodes`)
    } finally {
      setCreating(false)
    }
  }

  const handleEditFinish = async (values: any) => {
    if (!editCluster) return
    await api.put(`/clusters/${editCluster.id}`, {
      ...values,
      environment: (values.environment || '').trim()
    })
    message.success('实例属性已更新')
    setEditCluster(null)
    await handleRefreshAll()
  }

  const handleSyncRemote = async (cl: LBClusterItem) => {
    setProbingId(cl.id)
    try {
      const res = await api.post<{
        synced_from: string
        vip_address: string
        created_pools: number
        created_listeners: number
      }>(`/clusters/${cl.id}/sync-remote`)
      const d = res.data
      message.success(
        `已从节点 ${d.synced_from} 同步：VIP ${d.vip_address || '无'}，新增监听 ${d.created_listeners} 个、服务器组 ${d.created_pools} 个`
      )
      await handleRefreshAll()
    } finally {
      setProbingId(null)
    }
  }

  const buildMoreMenu = (cl: LBClusterItem): MenuProps['items'] => [
    {
      key: 'nodes',
      label: '节点管理',
      onClick: () => navigate(`/load-balancers/${cl.id}?tab=nodes`)
    },
    ...(canManageNode
      ? [
          {
            key: 'sync_remote',
            icon: <CloudDownloadOutlined />,
            label: '从节点同步存量配置与 VIP',
            onClick: () => handleSyncRemote(cl)
          },
          {
            key: 'probe',
            icon: <RadarChartOutlined />,
            label: probingId === cl.id ? '巡检中...' : '立即巡检节点',
            onClick: () => handleProbe(cl.id)
          }
        ]
      : []),
    ...(canCreateLB
      ? [
          {
            key: 'edit',
            label: '编辑实例属性',
            onClick: () => {
              setEditCluster(cl)
              editForm.setFieldsValue({
                name: cl.name,
                environment: cl.environment,
                description: cl.description
              })
            }
          }
        ]
      : []),
    {
      key: 'topology',
      label: '查看流量拓扑',
      onClick: () => navigate(`/load-balancers/${cl.id}?tab=topology`)
    },
    ...(canDeleteLB
      ? [
          { type: 'divider' as const },
          {
            key: 'delete',
            danger: true,
            label: '删除实例',
            onClick: () => handleDelete(cl)
          }
        ]
      : [])
  ]

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">负载均衡实例</h1>
          <SoftTag tone="blue">共 {allClusters.length} 个实例</SoftTag>
        </div>
        <Space size={8}>
          {canManageNode && allClusters.length > 0 && (
            <Button
              className="sky-btn-outline"
              icon={<RadarChartOutlined />}
              loading={batchProbing}
              onClick={handleBatchProbe}
            >
              全部巡检
            </Button>
          )}
          {canCreateLB && (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                createForm.resetFields()
                setCreateOpen(true)
              }}
            >
              新建实例
            </Button>
          )}
        </Space>
      </div>

      {allClusters.length > 0 && (
        <div className="alb-kpi-grid">
          <div className="alb-kpi-card">
            <div className="alb-kpi-top">
              <span>纳管实例总数</span>
              <SoftTag tone="blue">双引擎统一</SoftTag>
            </div>
            <div className="alb-kpi-val mono-num">
              {lbStats.total}
              <span className="text-[12px] font-normal text-[#86909c]">个实例</span>
            </div>
            <div className="alb-kpi-sub">
              <span>
                HAProxy <strong className="mono-num text-[#1d2129]">{lbStats.hapCount}</strong>
              </span>
              <span>
                Nginx <strong className="mono-num text-[#1d2129]">{lbStats.ngxCount}</strong>
              </span>
            </div>
          </div>

          <div className="alb-kpi-card">
            <div className="alb-kpi-top">
              <span>高可用节点在线</span>
              <SoftTag
                tone={
                  lbStats.totalNodes > 0 && lbStats.onlineNodes === lbStats.totalNodes
                    ? 'green'
                    : 'amber'
                }
              >
                {lbStats.failoverCount > 0 ? '存在备机接管' : 'HA 正常'}
              </SoftTag>
            </div>
            <div className="alb-kpi-val mono-num text-[#009a29]">
              {lbStats.onlineNodes}
              <span className="text-[12px] font-normal text-[#86909c]">
                / {lbStats.totalNodes} 节点在线
              </span>
            </div>
            <div className="alb-kpi-sub">
              <span>
                Keepalived VIP 实例{' '}
                <strong className="mono-num text-[#1d2129]">{lbStats.haCount}</strong>
              </span>
            </div>
          </div>

          <div className="alb-kpi-card">
            <div className="alb-kpi-top">
              <span>转发规则规模</span>
              <SoftTag tone="purple">L4 / L7</SoftTag>
            </div>
            <div className="alb-kpi-val mono-num">
              {lbStats.totalListeners}
              <span className="text-[12px] font-normal text-[#86909c]">
                监听 · {lbStats.totalPools} 服务器组
              </span>
            </div>
            <div className="alb-kpi-sub">
              <span>变更自动校验并零中断热加载</span>
            </div>
          </div>

          <div className="alb-kpi-card">
            <div className="alb-kpi-top">
              <span>实时总吞吐 / 并发</span>
              <SoftTag tone="slate">实时采样</SoftTag>
            </div>
            <div className="alb-kpi-val mono-num">
              {(lbStats.totalIn + lbStats.totalOut).toFixed(1)}
              <span className="text-[12px] font-normal text-[#86909c]">
                Mbps · {lbStats.totalConns} 连接
              </span>
            </div>
            <div className="alb-kpi-sub">
              <span>
                入站 <strong className="mono-num text-[#009a29]">{lbStats.totalIn.toFixed(1)}M</strong>
              </span>
              <span>
                出站 <strong className="mono-num text-[#1d2129]">{lbStats.totalOut.toFixed(1)}M</strong>
              </span>
            </div>
          </div>
        </div>
      )}

      {allClusters.length === 0 && !loading ? (
        <div className="sky-panel flex flex-col items-center justify-center px-6 py-24 text-center">
          <svg width="42" height="42" viewBox="0 0 24 24" fill="none" className="mb-3 opacity-60">
            <rect x="3" y="4" width="18" height="6" rx="1.5" stroke="#0068ff" strokeWidth="1.5" />
            <rect x="3" y="14" width="18" height="6" rx="1.5" stroke="#64748b" strokeWidth="1.5" />
            <circle cx="7" cy="7" r="1" fill="#0068ff" />
            <circle cx="7" cy="17" r="1" fill="#64748b" />
          </svg>
          <div className="text-[14px] font-semibold text-[#181d28]">暂无纳管的负载均衡实例</div>
          <div className="mb-5 mt-1.5 text-[12px] text-[#6b778c]">
            点击下方按钮添加你的 HAProxy 或 Nginx 实例，接入节点后自动发现存量配置与高可用 VIP。
          </div>
          {canCreateLB && (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                createForm.resetFields()
                setCreateOpen(true)
              }}
            >
              新建负载均衡实例
            </Button>
          )}
        </div>
      ) : (
        <div className="sky-panel overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f6] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="alb-seg-group">
                <button
                  type="button"
                  className={`alb-seg-btn ${engineTab === 'all' ? 'active' : ''}`}
                  onClick={() => setEngineTab('all')}
                >
                  全部实例 ({lbStats.total})
                </button>
                <button
                  type="button"
                  className={`alb-seg-btn ${engineTab === 'haproxy' ? 'active' : ''}`}
                  onClick={() => setEngineTab('haproxy')}
                >
                  HAProxy ({lbStats.hapCount})
                </button>
                <button
                  type="button"
                  className={`alb-seg-btn ${engineTab === 'nginx' ? 'active' : ''}`}
                  onClick={() => setEngineTab('nginx')}
                >
                  Nginx ({lbStats.ngxCount})
                </button>
              </div>
              {groups.length > 0 && (
                <Select
                  size="middle"
                  style={{ minWidth: 128 }}
                  value={groupFilter}
                  onChange={(val) => setGroupFilter(val)}
                  options={[
                    { value: 'all', label: '全部分组' },
                    ...groups.map((g) => ({ value: g, label: g }))
                  ]}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Input
                size="middle"
                style={{ width: 200 }}
                prefix={<SearchOutlined style={{ color: '#86909c' }} />}
                value={searchKeyword}
                onChange={(e) => setSearchKeyword(e.target.value)}
                allowClear
              />
              <Button
                size="middle"
                icon={<ReloadOutlined spin={loading} />}
                onClick={handleRefreshAll}
                title="刷新"
              />
            </div>
          </div>

          <Table<LBClusterItem>
            rowKey="id"
            loading={loading}
            scroll={{ x: 'max-content' }}
            dataSource={filteredClusters}
            pagination={{ pageSize: 15, showSizeChanger: false }}
            columns={[
              {
                title: '实例名称 / 引擎',
                render: (_, r) => (
                  <div>
                    <div className="flex items-center gap-2">
                      <Link
                        to={`/load-balancers/${r.id}?tab=listeners`}
                        className="font-semibold text-[#0064c8] hover:underline"
                      >
                        {r.name}
                      </Link>
                      <SoftTag
                        tone={r.engine === 'nginx' ? 'green' : 'blue'}
                        className="mono-num"
                      >
                        {r.detected_engine_version || (r.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                      </SoftTag>
                    </div>
                    {(r.environment || r.keepalived_enabled) && (
                      <div className="mt-0.5 text-[11px] text-[#86909c]">
                        {[r.environment, r.keepalived_enabled ? `Keepalived VRID ${r.vrrp_router_id}` : '']
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    )}
                  </div>
                )
              },
              {
                title: '服务地址 (VIP)',
                width: 158,
                render: (_, r) =>
                  r.keepalived_enabled && r.vip_address ? (
                    <div className="whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span className="mono-num font-semibold text-[#1d2129]">
                          {r.vip_address}/{r.vip_cidr}
                        </span>
                        {r.vip_failover_active && (
                          <SoftTag tone="amber">备机接管</SoftTag>
                        )}
                      </div>
                      <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                        {r.vip_holder_node ? `承载：${r.vip_holder_node}` : 'VIP 未挂载'}
                      </div>
                    </div>
                  ) : r.nodes.length > 0 ? (
                    <div>
                      <div className="mono-num font-semibold text-[#1d2129]">{r.nodes[0].address}</div>
                      <div className="mt-0.5 text-[11px] text-[#86909c]">节点直连</div>
                    </div>
                  ) : (
                    <span className="text-[#86909c]">待接入节点</span>
                  )
              },
              {
                title: '高可用节点',
                width: 118,
                render: (_, r) => {
                  const pct =
                    r.node_count > 0 ? Math.round((r.online_node_count / r.node_count) * 100) : 0
                  const fillClass = pct === 100 ? '' : pct > 0 ? 'warn' : 'err'
                  return (
                    <div className="whitespace-nowrap">
                      <span className="cloud-health-track">
                        <span
                          className={`cloud-health-fill ${fillClass}`}
                          style={{ display: 'block', width: `${pct}%` }}
                        />
                      </span>
                      <span className="mono-num text-[12px]">
                        {r.online_node_count}/{r.node_count} 在线
                      </span>
                    </div>
                  )
                }
              },
              {
                title: '流量链路',
                width: 162,
                render: (_, r) => (
                  <div className="cloud-flow-chain mono-num">
                    <Link
                      to={`/load-balancers/${r.id}?tab=listeners`}
                      className="cloud-flow-node hover:border-[#0064c8] hover:text-[#0064c8]"
                    >
                      {r.listener_count} 监听
                    </Link>
                    <span className="text-[#9aa5b5]">→</span>
                    <Link
                      to={`/load-balancers/${r.id}?tab=pools`}
                      className="cloud-flow-node hover:border-[#0064c8] hover:text-[#0064c8]"
                    >
                      {r.pool_count} 后端组
                    </Link>
                  </div>
                )
              },
              {
                title: '入 / 出带宽',
                width: 112,
                render: (_, r) => {
                  const m = instMetrics[String(r.id)]
                  const inM = m ? m.in_mbps : 0
                  const outM = m ? m.out_mbps : 0
                  return (
                    <span className="mono-num whitespace-nowrap">
                      <span className="text-[#009a29]">{inM.toFixed(1)}M</span>
                      {' / '}
                      <span className="font-semibold">{outM.toFixed(1)}M</span>
                    </span>
                  )
                }
              },
              {
                title: 'QPS / 并发',
                width: 96,
                render: (_, r) => {
                  const m = instMetrics[String(r.id)]
                  const qps = m ? m.qps : 0
                  const conns = m
                    ? m.active_conns
                    : r.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
                  return (
                    <span className="mono-num whitespace-nowrap">
                      {qps}/s · {conns}
                    </span>
                  )
                }
              },
              {
                title: '波形',
                width: 72,
                render: (_, r) => {
                  const m = instMetrics[String(r.id)]
                  return <SparklineSvg values={m?.spark || [0, 0]} width={58} height={20} />
                }
              },
              {
                title: '操作',
                width: 196,
                align: 'right',
                render: (_, r) => (
                  <div className="whitespace-nowrap">
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => navigate(`/monitor?cluster_id=${r.id}`)}
                    >
                      监控
                    </Button>
                    <span className="ali-sep">|</span>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => navigate(`/load-balancers/${r.id}?tab=listeners`)}
                    >
                      监听
                    </Button>
                    <span className="ali-sep">|</span>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => navigate(`/load-balancers/${r.id}?tab=pools`)}
                    >
                      后端组
                    </Button>
                    <span className="ali-sep">|</span>
                    <Dropdown menu={{ items: buildMoreMenu(r) }} trigger={['click']}>
                      <Button type="link" size="small" style={{ padding: 0 }}>
                        更多 <DownOutlined style={{ fontSize: 10 }} />
                      </Button>
                    </Dropdown>
                  </div>
                )
              }
            ]}
          />
        </div>
      )}

      {/* Single-Step Clean Creation Modal (VIP auto-detected on node onboarding) */}
      <Modal
        title="新建负载均衡实例"
        width={480}
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={handleCreateFinish}
        confirmLoading={creating}
        okText="确认创建"
        cancelText="取消"
      >
        <Form
          form={createForm}
          layout="vertical"
          initialValues={{
            engine: 'haproxy',
            environment: ''
          }}
          style={{ paddingTop: 8 }}
        >
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="实例名称"
              name="name"
              rules={[{ required: true, message: '请填写实例名称' }]}
            >
              <Input />
            </Form.Item>
            <Form.Item label="自定义分组（选填）" name="environment">
              <Input />
            </Form.Item>
          </div>
          <Form.Item label="负载均衡引擎" name="engine" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'haproxy', label: 'HAProxy' },
                { value: 'nginx', label: 'Nginx' }
              ]}
            />
          </Form.Item>
          <Form.Item label="备注说明" name="description" style={{ marginBottom: 0 }}>
            <Input />
          </Form.Item>
        </Form>
      </Modal>

      {/* Edit Cluster Drawer with clean bottom footer */}
      <Drawer
        title={editCluster ? `编辑实例：${editCluster.name}` : '编辑实例'}
        width={460}
        open={editCluster !== null}
        onClose={() => setEditCluster(null)}
        footer={
          <Space>
            <Button onClick={() => setEditCluster(null)}>取消</Button>
            <Button type="primary" onClick={() => editForm.submit()}>
              保存修改
            </Button>
          </Space>
        }
      >
        <Form form={editForm} layout="vertical" onFinish={handleEditFinish}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="实例名称" name="name" rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item label="自定义分组（选填）" name="environment">
              <Input />
            </Form.Item>
          </div>
          <Form.Item label="备注说明" name="description">
            <Input />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
