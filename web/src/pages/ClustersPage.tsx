import React, { useEffect, useState } from 'react'
import {
  CodeOutlined,
  DeleteOutlined,
  FileTextOutlined,
  ImportOutlined,
  PlusOutlined,
  ReloadOutlined
} from '@ant-design/icons'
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
  Tabs,
  Tag
} from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { CredentialItem, LBClusterItem, LBNodeItem } from '../types'

export const ClustersPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite } = useAuth()
  const { clusters, refreshClusters } = useCluster()
  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [probingId, setProbingId] = useState<number | null>(null)

  const [clusterDrawerOpen, setClusterDrawerOpen] = useState(false)
  const [clusterForm] = Form.useForm()

  const [nodeClusterId, setNodeClusterId] = useState<number | null>(null)
  const [nodeForm] = Form.useForm()
  const authMethod = Form.useWatch('auth_method', nodeForm) || 'password'
  const keepalivedOn = Form.useWatch('keepalived_enabled', clusterForm) ?? true

  const [kaDrawer, setKaDrawer] = useState<{ title: string; master: string; backup: string } | null>(
    null
  )
  const [importCluster, setImportCluster] = useState<LBClusterItem | null>(null)
  const [importForm] = Form.useForm()

  const [logNode, setLogNode] = useState<LBNodeItem | null>(null)
  const [logType, setLogType] = useState<'access' | 'error'>('access')
  const [logFilter, setLogFilter] = useState('')
  const [logText, setLogText] = useState('')

  useEffect(() => {
    api.get<CredentialItem[]>('/credentials').then((r) => setCreds(r.data))
  }, [])

  const onCreateCluster = async (values: any) => {
    await api.post('/clusters', values)
    message.success('负载均衡实例已创建')
    setClusterDrawerOpen(false)
    clusterForm.resetFields()
    await refreshClusters()
  }

  const onDeleteCluster = async (id: number) => {
    await api.delete(`/clusters/${id}`)
    message.success('实例已删除')
    await refreshClusters()
  }

  const onProbeCluster = async (id: number) => {
    setProbingId(id)
    try {
      await api.post(`/clusters/${id}/probe`)
      message.success('节点状态与漂移巡检完成')
      await refreshClusters()
    } finally {
      setProbingId(null)
    }
  }

  const onCreateNode = async (values: any) => {
    if (!nodeClusterId) return
    await api.post('/clusters/nodes', { ...values, cluster_id: nodeClusterId })
    message.success('节点已接入实例')
    setNodeClusterId(null)
    nodeForm.resetFields()
    await refreshClusters()
  }

  const onDeleteNode = async (id: number) => {
    await api.delete(`/clusters/nodes/${id}`)
    message.success('节点已移除')
    await refreshClusters()
  }

  const openKaDrawer = async (cl: LBClusterItem) => {
    const res = await api.get<{ master: string; backup: string }>(
      `/clusters/${cl.id}/keepalived-preview`
    )
    setKaDrawer({ title: cl.name, ...res.data })
  }

  const onImportConfig = async (values: { raw_config: string }) => {
    if (!importCluster) return
    const res = await api.post(`/clusters/${importCluster.id}/import-config`, values)
    message.success(
      `已解析导入 ${res.data.created_pools} 个后端组、${res.data.created_servers} 个后端节点`
    )
    setImportCluster(null)
    importForm.resetFields()
    await refreshClusters()
  }

  const fetchNodeLogs = async (node: LBNodeItem, t: 'access' | 'error', f: string) => {
    setLogText('正在读取远端日志...')
    const res = await api.get<{ ok: boolean; content: string }>(`/clusters/nodes/${node.id}/logs`, {
      params: { log_type: t, status_filter: f, lines: 120 }
    })
    setLogText(res.data.content)
  }

  const renderNodeTable = (cl: LBClusterItem) => (
    <Table<LBNodeItem>
      rowKey="id"
      size="small"
      pagination={false}
      dataSource={cl.nodes}
      columns={[
        {
          title: '节点名称',
          dataIndex: 'name',
          render: (v: string, r) => (
            <Space size={6}>
              <span className="font-medium">{v}</span>
              {r.vip_holder && <Tag color="success">VIP</Tag>}
            </Space>
          )
        },
        {
          title: 'SSH 连接',
          render: (_, r) => (
            <span className="font-mono text-xs text-[#4e5969]">
              {r.ssh_user}@{r.address}:{r.ssh_port}
            </span>
          )
        },
        {
          title: '主备角色',
          render: (_, r) => (
            <span className="font-mono text-xs">
              {r.role} / 优先级 {r.vrrp_priority}
            </span>
          )
        },
        {
          title: '健康状态',
          dataIndex: 'status',
          render: (s: string) => (
            <Badge
              status={s === 'online' ? 'success' : s === 'offline' ? 'error' : 'default'}
              text={s}
            />
          )
        },
        {
          title: '引擎版本',
          dataIndex: 'engine_version',
          ellipsis: true,
          render: (v: string) => <span className="font-mono text-xs">{v || '-'}</span>
        },
        {
          title: '配置校验',
          render: (_, r) =>
            r.drift_detected ? (
              <Tag color="warning">远端已变更</Tag>
            ) : (
              <span className="font-mono text-xs text-[#86909c]">{r.config_sha256 || '一致'}</span>
            )
        },
        {
          title: '活跃连接',
          dataIndex: 'active_conns',
          render: (v: number) => <span className="font-mono text-xs">{v}</span>
        },
        {
          title: '操作',
          align: 'right',
          render: (_, r) => (
            <Space size={8}>
              <Button
                type="link"
                size="small"
                icon={<FileTextOutlined />}
                onClick={() => {
                  setLogNode(r)
                  setLogType('access')
                  setLogFilter('')
                  fetchNodeLogs(r, 'access', '')
                }}
              >
                日志
              </Button>
              {canWrite && (
                <Popconfirm title="确认从该实例移除此节点？" onConfirm={() => onDeleteNode(r.id)}>
                  <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              )}
            </Space>
          )
        }
      ]}
    />
  )

  return (
    <Card
      size="small"
      bordered={false}
      title="负载均衡实例列表"
      extra={
        canWrite && (
          <Button
            type="primary"
            size="small"
            icon={<PlusOutlined />}
            onClick={() => setClusterDrawerOpen(true)}
          >
            新建实例
          </Button>
        )
      }
    >
      <Table<LBClusterItem>
        rowKey="id"
        size="middle"
        pagination={false}
        dataSource={clusters}
        expandable={{
          defaultExpandAllRows: true,
          expandedRowRender: (record) => renderNodeTable(record)
        }}
        columns={[
          {
            title: '实例名称',
            dataIndex: 'name',
            render: (v: string, r) => (
              <div>
                <div className="font-medium text-[#1d2129]">{v}</div>
                {r.description && <div className="text-xs text-[#86909c]">{r.description}</div>}
              </div>
            )
          },
          {
            title: '引擎类型',
            dataIndex: 'engine',
            render: (v: string) => (
              <Tag color={v === 'haproxy' ? 'blue' : 'green'}>
                {v === 'haproxy' ? 'HAProxy' : 'Nginx'}
              </Tag>
            )
          },
          {
            title: '环境',
            dataIndex: 'environment',
            render: (v: string) => <Tag>{v}</Tag>
          },
          {
            title: 'Keepalived VIP',
            render: (_, r) =>
              r.keepalived_enabled && r.vip_address ? (
                <span className="font-mono text-xs">
                  {r.vip_address}/{r.vip_cidr} (VRID {r.vrrp_router_id})
                </span>
              ) : (
                '-'
              )
          },
          {
            title: '版本 / 节点',
            render: (_, r) => (
              <span className="font-mono text-xs text-[#4e5969]">
                v{r.config_version} · {r.online_node_count}/{r.node_count} 在线
              </span>
            )
          },
          {
            title: '操作',
            align: 'right',
            render: (_, r) => (
              <Space size={4}>
                {r.keepalived_enabled && (
                  <Button
                    type="link"
                    size="small"
                    icon={<CodeOutlined />}
                    onClick={() => openKaDrawer(r)}
                  >
                    Keepalived
                  </Button>
                )}
                {canWrite && (
                  <>
                    <Button
                      type="link"
                      size="small"
                      icon={<ImportOutlined />}
                      onClick={() => setImportCluster(r)}
                    >
                      导入配置
                    </Button>
                    <Button
                      type="link"
                      size="small"
                      icon={<ReloadOutlined />}
                      loading={probingId === r.id}
                      onClick={() => onProbeCluster(r.id)}
                    >
                      探测
                    </Button>
                    <Button
                      type="link"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => setNodeClusterId(r.id)}
                    >
                      接入节点
                    </Button>
                    <Popconfirm
                      title="确认删除该负载均衡实例及其下属配置？"
                      onConfirm={() => onDeleteCluster(r.id)}
                    >
                      <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  </>
                )}
              </Space>
            )
          }
        ]}
      />

      <Drawer
        title="新建负载均衡实例"
        width={480}
        open={clusterDrawerOpen}
        onClose={() => setClusterDrawerOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setClusterDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => clusterForm.submit()}>
              创建
            </Button>
          </Space>
        }
      >
        <Form
          form={clusterForm}
          layout="vertical"
          initialValues={{
            engine: 'haproxy',
            environment: 'prod',
            keepalived_enabled: true,
            vip_cidr: 24,
            vrrp_router_id: 55,
            vrrp_interface: 'ens18'
          }}
          onFinish={onCreateCluster}
        >
          <Form.Item label="实例名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="引擎类型" name="engine" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'haproxy', label: 'HAProxy' },
                { value: 'nginx', label: 'Nginx' }
              ]}
            />
          </Form.Item>
          <Form.Item label="所属环境" name="environment">
            <Select
              options={[
                { value: 'prod', label: 'prod' },
                { value: 'staging', label: 'staging' },
                { value: 'dev', label: 'dev' }
              ]}
            />
          </Form.Item>
          <Form.Item label="备注说明" name="description">
            <Input />
          </Form.Item>
          <Form.Item label="启用 Keepalived 高可用" name="keepalived_enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          {keepalivedOn && (
            <>
              <Form.Item label="虚拟 IP" name="vip_address">
                <Input />
              </Form.Item>
              <Form.Item label="掩码位数" name="vip_cidr">
                <InputNumber min={8} max={32} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item label="绑定网卡" name="vrrp_interface">
                <Input />
              </Form.Item>
              <Form.Item label="VRRP Router ID" name="vrrp_router_id">
                <InputNumber min={1} max={255} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item label="VRRP 认证口令" name="vrrp_auth_pass">
                <Input.Password />
              </Form.Item>
            </>
          )}
        </Form>
      </Drawer>

      <Drawer
        title="接入 LB 节点"
        width={480}
        open={nodeClusterId !== null}
        onClose={() => setNodeClusterId(null)}
        extra={
          <Space>
            <Button onClick={() => setNodeClusterId(null)}>取消</Button>
            <Button type="primary" onClick={() => nodeForm.submit()}>
              保存节点
            </Button>
          </Space>
        }
      >
        <Form
          form={nodeForm}
          layout="vertical"
          initialValues={{
            ssh_port: 22,
            ssh_user: 'root',
            auth_method: 'password',
            role: 'master',
            vrrp_priority: 100,
            admin_socket: '/run/haproxy/admin.sock',
            stub_status_url: 'http://127.0.0.1/nginx_status'
          }}
          onFinish={onCreateNode}
        >
          <Form.Item label="节点名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="主机 IP" name="address" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="SSH 端口" name="ssh_port">
            <InputNumber min={1} max={65535} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="SSH 用户名" name="ssh_user">
            <Input />
          </Form.Item>
          <Form.Item label="节点角色" name="role">
            <Select
              options={[
                { value: 'master', label: '主节点' },
                { value: 'backup', label: '备节点' },
                { value: 'standalone', label: '单节点' }
              ]}
            />
          </Form.Item>
          <Form.Item label="VRRP 优先级" name="vrrp_priority">
            <InputNumber min={1} max={254} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="认证方式" name="auth_method">
            <Select
              options={[
                { value: 'password', label: '密码登录' },
                { value: 'key', label: '私钥登录' },
                { value: 'credential', label: '引用凭据库' }
              ]}
            />
          </Form.Item>
          {authMethod === 'password' && (
            <Form.Item label="SSH 密码" name="password">
              <Input.Password />
            </Form.Item>
          )}
          {authMethod === 'key' && (
            <Form.Item label="SSH 私钥内容" name="private_key">
              <Input.TextArea rows={4} />
            </Form.Item>
          )}
          {authMethod === 'credential' && (
            <Form.Item label="绑定凭据" name="credential_id">
              <Select
                options={creds.map((c) => ({
                  value: c.id,
                  label: `${c.name} (${c.username})`
                }))}
              />
            </Form.Item>
          )}
        </Form>
      </Drawer>

      <Drawer
        title={kaDrawer ? `Keepalived 配置 · ${kaDrawer.title}` : 'Keepalived 配置'}
        width={760}
        open={kaDrawer !== null}
        onClose={() => setKaDrawer(null)}
      >
        {kaDrawer && (
          <Tabs
            items={[
              {
                key: 'master',
                label: 'MASTER 节点',
                children: (
                  <pre className="code-viewer p-4" style={{ maxHeight: '72vh' }}>
                    {kaDrawer.master}
                  </pre>
                )
              },
              {
                key: 'backup',
                label: 'BACKUP 节点',
                children: (
                  <pre className="code-viewer p-4" style={{ maxHeight: '72vh' }}>
                    {kaDrawer.backup}
                  </pre>
                )
              }
            ]}
          />
        )}
      </Drawer>

      <Drawer
        title={importCluster ? `导入存量配置 · ${importCluster.name}` : '导入存量配置'}
        width={620}
        open={importCluster !== null}
        onClose={() => setImportCluster(null)}
        extra={
          <Space>
            <Button onClick={() => setImportCluster(null)}>取消</Button>
            <Button type="primary" onClick={() => importForm.submit()}>
              解析导入
            </Button>
          </Space>
        }
      >
        <Form form={importForm} layout="vertical" onFinish={onImportConfig}>
          <Form.Item label="原始配置文件内容" name="raw_config" rules={[{ required: true }]}>
            <Input.TextArea rows={18} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title={logNode ? `实时日志 · ${logNode.name} (${logNode.address})` : '节点日志'}
        width={820}
        open={logNode !== null}
        onClose={() => setLogNode(null)}
      >
        {logNode && (
          <div className="space-y-3">
            <Space>
              <Select
                size="small"
                style={{ width: 110 }}
                value={logType}
                onChange={(v) => setLogType(v)}
                options={[
                  { value: 'access', label: '访问日志' },
                  { value: 'error', label: '错误日志' }
                ]}
              />
              <span className="text-xs text-[#4e5969]">过滤词</span>
              <Input
                size="small"
                style={{ width: 200 }}
                value={logFilter}
                onChange={(e) => setLogFilter(e.target.value)}
              />
              <Button
                type="primary"
                size="small"
                onClick={() => fetchNodeLogs(logNode, logType, logFilter)}
              >
                查询
              </Button>
            </Space>
            <pre className="code-viewer p-4" style={{ height: '70vh' }}>
              {logText}
            </pre>
          </div>
        )}
      </Drawer>
    </Card>
  )
}
