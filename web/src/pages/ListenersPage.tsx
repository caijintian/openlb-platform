import React, { useEffect, useState } from 'react'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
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
import type { ListenerRouteItem, SSLCertificateItem, UpstreamPoolItem } from '../types'

export const ListenersPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite } = useAuth()
  const { activeClusterId, activeCluster } = useCluster()
  const [listeners, setListeners] = useState<ListenerRouteItem[]>([])
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [form] = Form.useForm()
  const protocol = Form.useWatch('protocol', form) || 'http'

  useEffect(() => {
    api.get<SSLCertificateItem[]>('/certificates').then((r) => setCerts(r.data))
  }, [])

  const loadData = async (cid: number) => {
    const [lRes, pRes] = await Promise.all([
      api.get<ListenerRouteItem[]>('/routing/listeners', { params: { cluster_id: cid } }),
      api.get<UpstreamPoolItem[]>('/routing/pools', { params: { cluster_id: cid } })
    ])
    setListeners(lRes.data)
    setPools(pRes.data)
  }

  useEffect(() => {
    if (activeClusterId !== null) loadData(activeClusterId)
  }, [activeClusterId])

  const onCreate = async (values: any) => {
    if (activeClusterId === null) return
    await api.post('/routing/listeners', { ...values, cluster_id: activeClusterId })
    message.success('监听器已创建')
    setDrawerOpen(false)
    form.resetFields()
    await loadData(activeClusterId)
  }

  const onToggle = async (lr: ListenerRouteItem) => {
    if (activeClusterId === null) return
    await api.put(`/routing/listeners/${lr.id}`, { enabled: !lr.enabled })
    await loadData(activeClusterId)
  }

  const onDelete = async (id: number) => {
    if (activeClusterId === null) return
    await api.delete(`/routing/listeners/${id}`)
    message.success('监听器已删除')
    await loadData(activeClusterId)
  }

  const poolNameMap = Object.fromEntries(pools.map((p) => [p.id, p.name]))

  return (
    <Card
      size="small"
      bordered={false}
      title={activeCluster ? `监听与转发规则 · ${activeCluster.name}` : '监听与转发规则'}
      extra={
        canWrite &&
        activeClusterId !== null && (
          <Button
            type="primary"
            size="small"
            icon={<PlusOutlined />}
            onClick={() => setDrawerOpen(true)}
          >
            新增监听
          </Button>
        )
      }
    >
      <Table<ListenerRouteItem>
        rowKey="id"
        size="middle"
        pagination={false}
        dataSource={listeners}
        columns={[
          {
            title: '监听名称',
            dataIndex: 'name',
            render: (v: string) => <span className="font-medium text-[#1d2129]">{v}</span>
          },
          {
            title: '协议端口',
            render: (_, r) => (
              <Tag color={r.protocol === 'https' ? 'green' : r.protocol === 'tcp' ? 'purple' : 'blue'}>
                {r.protocol.toUpperCase()} {r.bind_address}:{r.bind_port}
              </Tag>
            )
          },
          {
            title: '匹配域名与路径',
            render: (_, r) => (
              <span className="font-mono text-xs text-[#4e5969]">
                {r.domains || '*'} {r.protocol !== 'tcp' ? r.path_prefix : ''}
              </span>
            )
          },
          {
            title: '默认后端组',
            dataIndex: 'default_pool_id',
            render: (pid: number | null) =>
              pid ? <span className="font-mono text-xs">{poolNameMap[pid] || pid}</span> : '-'
          },
          {
            title: '附加策略',
            render: (_, r) => (
              <Space size={4} wrap>
                {r.http2_enabled && r.protocol === 'https' && <Tag>HTTP/2</Tag>}
                {r.websocket_enabled && <Tag>WebSocket</Tag>}
                {r.rate_limit_rps > 0 && <Tag color="orange">{r.rate_limit_rps} rps</Tag>}
                {r.ip_whitelist && <Tag>白名单</Tag>}
                {r.ip_blacklist && <Tag color="red">黑名单</Tag>}
              </Space>
            )
          },
          {
            title: '启用',
            dataIndex: 'enabled',
            render: (v: boolean, r) => (
              <Switch size="small" checked={v} disabled={!canWrite} onChange={() => onToggle(r)} />
            )
          },
          {
            title: '操作',
            align: 'right',
            render: (_, r) =>
              canWrite && (
                <Popconfirm title="确认删除此监听规则？" onConfirm={() => onDelete(r.id)}>
                  <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              )
          }
        ]}
      />

      <Drawer
        title="新增监听规则"
        width={520}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => form.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form
          form={form}
          layout="vertical"
          initialValues={{
            protocol: 'http',
            bind_address: '0.0.0.0',
            bind_port: 80,
            path_prefix: '/',
            rate_limit_rps: 0,
            http2_enabled: true,
            websocket_enabled: false,
            ssl_redirect: false,
            proxy_protocol: false
          }}
          onFinish={onCreate}
        >
          <Form.Item label="名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="监听协议" name="protocol">
            <Select
              options={[
                { value: 'http', label: 'HTTP' },
                { value: 'https', label: 'HTTPS' },
                { value: 'tcp', label: 'TCP' }
              ]}
            />
          </Form.Item>
          <Form.Item label="绑定地址" name="bind_address">
            <Input />
          </Form.Item>
          <Form.Item label="监听端口" name="bind_port" rules={[{ required: true }]}>
            <InputNumber min={1} max={65535} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="默认后端服务器组" name="default_pool_id">
            <Select
              allowClear
              options={pools.map((p) => ({ value: p.id, label: `${p.name} (${p.protocol})` }))}
            />
          </Form.Item>
          {protocol !== 'tcp' && (
            <>
              <Form.Item label="匹配域名" name="domains">
                <Input />
              </Form.Item>
              <Form.Item label="路径前缀" name="path_prefix">
                <Input />
              </Form.Item>
            </>
          )}
          {protocol === 'https' && (
            <Form.Item label="绑定证书" name="certificate_id">
              <Select
                allowClear
                options={certs.map((c) => ({ value: c.id, label: `${c.name} · ${c.domains}` }))}
              />
            </Form.Item>
          )}
          <Form.Item label="单 IP 限速阈值" name="rate_limit_rps">
            <InputNumber min={0} max={100000} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="IP 白名单" name="ip_whitelist">
            <Input />
          </Form.Item>
          <Form.Item label="IP 黑名单" name="ip_blacklist">
            <Input />
          </Form.Item>
          <Space size={24}>
            <Form.Item label="HTTP/2" name="http2_enabled" valuePropName="checked">
              <Switch size="small" />
            </Form.Item>
            <Form.Item label="WebSocket" name="websocket_enabled" valuePropName="checked">
              <Switch size="small" />
            </Form.Item>
            <Form.Item label="强制 HTTPS" name="ssl_redirect" valuePropName="checked">
              <Switch size="small" />
            </Form.Item>
            <Form.Item label="Proxy Protocol" name="proxy_protocol" valuePropName="checked">
              <Switch size="small" />
            </Form.Item>
          </Space>
          <Form.Item label="自定义原生指令" name="custom_directives">
            <Input.TextArea rows={3} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </Form.Item>
        </Form>
      </Drawer>
    </Card>
  )
}
