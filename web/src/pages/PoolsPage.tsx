import React, { useEffect, useState } from 'react'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Badge,
  Button,
  Card,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag
} from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { BackendServerItem, UpstreamPoolItem } from '../types'

export const PoolsPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite } = useAuth()
  const { activeClusterId, activeCluster } = useCluster()
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [runtimeLog, setRuntimeLog] = useState('')

  const [poolDrawerOpen, setPoolDrawerOpen] = useState(false)
  const [poolForm] = Form.useForm()
  const hcType = Form.useWatch('health_check_type', poolForm) || 'http'

  const [serverPoolId, setServerPoolId] = useState<number | null>(null)
  const [serverForm] = Form.useForm()

  const loadPools = async (cid: number) => {
    const res = await api.get<UpstreamPoolItem[]>('/routing/pools', { params: { cluster_id: cid } })
    setPools(res.data)
  }

  useEffect(() => {
    if (activeClusterId !== null) loadPools(activeClusterId)
  }, [activeClusterId])

  const onCreatePool = async (values: any) => {
    if (activeClusterId === null) return
    await api.post('/routing/pools', { ...values, cluster_id: activeClusterId })
    message.success('后端服务器组已创建')
    setPoolDrawerOpen(false)
    poolForm.resetFields()
    await loadPools(activeClusterId)
  }

  const onDeletePool = async (id: number) => {
    if (activeClusterId === null) return
    await api.delete(`/routing/pools/${id}`)
    message.success('后端服务器组已删除')
    await loadPools(activeClusterId)
  }

  const onAddServer = async (values: any) => {
    if (!serverPoolId || activeClusterId === null) return
    await api.post('/routing/servers', { ...values, pool_id: serverPoolId })
    message.success('后端服务器已添加')
    setServerPoolId(null)
    serverForm.resetFields()
    await loadPools(activeClusterId)
  }

  const onRuntimeControl = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    if (activeClusterId === null) return
    const res = await api.post<{ logs: string[] }>(`/routing/servers/${srv.id}/runtime`, {
      ...patch,
      apply_live: true
    })
    setRuntimeLog(res.data.logs.join('\n'))
    message.success(`已向 ${srv.name} 下发实时调控指令`)
    await loadPools(activeClusterId)
  }

  const onDeleteServer = async (id: number) => {
    if (activeClusterId === null) return
    await api.delete(`/routing/servers/${id}`)
    message.success('后端节点已移除')
    await loadPools(activeClusterId)
  }

  const renderServersTable = (pool: UpstreamPoolItem) => (
    <Table<BackendServerItem>
      rowKey="id"
      size="small"
      pagination={false}
      dataSource={pool.servers}
      columns={[
        {
          title: '服务器名称',
          dataIndex: 'name',
          render: (v: string, r) => (
            <Space size={6}>
              <span className="font-medium">{v}</span>
              {r.is_backup && <Tag>热备</Tag>}
            </Space>
          )
        },
        {
          title: '后端地址',
          render: (_, r) => (
            <span className="font-mono text-xs text-[#4e5969]">
              {r.address}:{r.port}
            </span>
          )
        },
        {
          title: '权重',
          dataIndex: 'weight',
          render: (v: number) => <span className="font-mono text-xs">{v}</span>
        },
        {
          title: '当前状态',
          render: (_, r) => (
            <Badge
              status={
                r.state === 'ready' ? 'success' : r.state === 'drain' ? 'warning' : 'error'
              }
              text={
                <span className="font-mono text-xs">
                  {r.state.toUpperCase()} · {r.runtime_status}
                </span>
              }
            />
          )
        },
        {
          title: '会话与探活',
          render: (_, r) => (
            <span className="font-mono text-xs text-[#86909c]">
              会话 {r.active_sessions} · {r.check_duration_ms}ms
            </span>
          )
        },
        {
          title: '实时摘流与调权',
          align: 'right',
          render: (_, r) =>
            canWrite && (
              <Space size={6}>
                <Button
                  size="small"
                  disabled={r.state === 'ready'}
                  onClick={() => onRuntimeControl(r, { state: 'ready' })}
                >
                  上线
                </Button>
                <Popconfirm
                  title="排空模式将不再分配新请求，存量连接处理完毕后下线，确认？"
                  onConfirm={() => onRuntimeControl(r, { state: 'drain' })}
                >
                  <Button size="small" disabled={r.state === 'drain'}>
                    排空
                  </Button>
                </Popconfirm>
                <Popconfirm
                  title="确认立即将此节点摘流进入维护状态？"
                  onConfirm={() => onRuntimeControl(r, { state: 'maint' })}
                >
                  <Button size="small" danger disabled={r.state === 'maint'}>
                    摘流
                  </Button>
                </Popconfirm>
                <Button
                  size="small"
                  onClick={() => onRuntimeControl(r, { weight: r.weight >= 100 ? 50 : 100 })}
                >
                  权重 {r.weight >= 100 ? '→ 50' : '→ 100'}
                </Button>
                <Popconfirm title="确认删除此后端节点？" onConfirm={() => onDeleteServer(r.id)}>
                  <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </Space>
            )
        }
      ]}
    />
  )

  return (
    <div className="space-y-4">
      <Card
        size="small"
        bordered={false}
        title={activeCluster ? `后端服务器组 · ${activeCluster.name}` : '后端服务器组'}
        extra={
          canWrite &&
          activeClusterId !== null && (
            <Button
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              onClick={() => setPoolDrawerOpen(true)}
            >
              新建服务器组
            </Button>
          )
        }
      >
        <Table<UpstreamPoolItem>
          rowKey="id"
          size="middle"
          pagination={false}
          dataSource={pools}
          expandable={{
            defaultExpandAllRows: true,
            expandedRowRender: (record) => renderServersTable(record)
          }}
          columns={[
            {
              title: '服务器组名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-medium text-[#1d2129]">{v}</span>
            },
            {
              title: '协议',
              dataIndex: 'protocol',
              render: (v: string) => <Tag>{v.toUpperCase()}</Tag>
            },
            {
              title: '调度算法',
              dataIndex: 'balance_algo',
              render: (v: string) => <span className="font-mono text-xs">{v}</span>
            },
            {
              title: '健康检查',
              render: (_, r) => (
                <span className="font-mono text-xs text-[#4e5969]">
                  {r.health_check_type}
                  {r.health_check_type === 'http' ? ` ${r.health_check_uri}` : ''} ·{' '}
                  {r.health_check_interval}ms
                </span>
              )
            },
            {
              title: '后端数量',
              render: (_, r) => <span className="font-mono text-xs">{r.servers.length} 台</span>
            },
            {
              title: '操作',
              align: 'right',
              render: (_, r) =>
                canWrite && (
                  <Space size={6}>
                    <Button
                      type="link"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => setServerPoolId(r.id)}
                    >
                      添加后端
                    </Button>
                    <Popconfirm title="确认删除该服务器组？" onConfirm={() => onDeletePool(r.id)}>
                      <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  </Space>
                )
            }
          ]}
        />
      </Card>

      {runtimeLog && (
        <Card
          size="small"
          bordered={false}
          title="最近一次实时指令回执"
          extra={
            <Button type="link" size="small" onClick={() => setRuntimeLog('')}>
              清空
            </Button>
          }
        >
          <pre className="code-viewer p-3">{runtimeLog}</pre>
        </Card>
      )}

      <Drawer
        title="新建后端服务器组"
        width={480}
        open={poolDrawerOpen}
        onClose={() => setPoolDrawerOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setPoolDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => poolForm.submit()}>
              创建
            </Button>
          </Space>
        }
      >
        <Form
          form={poolForm}
          layout="vertical"
          initialValues={{
            protocol: 'http',
            balance_algo: 'roundrobin',
            health_check_type: 'http',
            health_check_uri: '/health',
            health_check_interval: 3000,
            health_check_fall: 3,
            health_check_rise: 2,
            keepalive_conns: 32
          }}
          onFinish={onCreatePool}
        >
          <Form.Item label="名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="协议" name="protocol">
            <Select
              options={[
                { value: 'http', label: 'HTTP' },
                { value: 'tcp', label: 'TCP' }
              ]}
            />
          </Form.Item>
          <Form.Item label="负载均衡算法" name="balance_algo">
            <Select
              options={[
                { value: 'roundrobin', label: '轮询' },
                { value: 'leastconn', label: '最小连接数' },
                { value: 'source', label: '源地址哈希' },
                { value: 'uri', label: 'URI 一致性哈希' }
              ]}
            />
          </Form.Item>
          <Form.Item label="健康检查方式" name="health_check_type">
            <Select
              options={[
                { value: 'http', label: 'HTTP 探活' },
                { value: 'tcp', label: 'TCP 端口探活' },
                { value: 'none', label: '关闭探活' }
              ]}
            />
          </Form.Item>
          {hcType === 'http' && (
            <Form.Item label="检查路径" name="health_check_uri">
              <Input />
            </Form.Item>
          )}
          <Form.Item label="检查周期 (ms)" name="health_check_interval">
            <InputNumber min={500} max={60000} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="长连接池大小" name="keepalive_conns">
            <InputNumber min={0} max={10000} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title="添加后端服务器"
        width={420}
        open={serverPoolId !== null}
        onClose={() => setServerPoolId(null)}
        extra={
          <Space>
            <Button onClick={() => setServerPoolId(null)}>取消</Button>
            <Button type="primary" onClick={() => serverForm.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form
          form={serverForm}
          layout="vertical"
          initialValues={{ port: 8080, weight: 100, maxconn: 1000, is_backup: false }}
          onFinish={onAddServer}
        >
          <Form.Item label="节点标识" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="服务器 IP" name="address" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="端口" name="port" rules={[{ required: true }]}>
            <InputNumber min={1} max={65535} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="权重" name="weight">
            <InputNumber min={0} max={256} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="最大并发连接" name="maxconn">
            <InputNumber min={0} max={1000000} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="设为热备节点" name="is_backup" valuePropName="checked">
            <Switch size="small" />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
