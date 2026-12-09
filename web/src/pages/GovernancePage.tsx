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
import type { CredentialItem, NotifyChannelItem, User } from '../types'

export const GovernancePage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite, isAdmin } = useAuth()
  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [channels, setChannels] = useState<NotifyChannelItem[]>([])
  const [users, setUsers] = useState<User[]>([])

  const [credOpen, setCredOpen] = useState(false)
  const [chOpen, setChOpen] = useState(false)
  const [userOpen, setUserOpen] = useState(false)
  const [credForm] = Form.useForm()
  const [chForm] = Form.useForm()
  const [userForm] = Form.useForm()
  const credType = Form.useWatch('cred_type', credForm) || 'ssh_password'

  const loadAll = async () => {
    const [cRes, nRes] = await Promise.all([
      api.get<CredentialItem[]>('/credentials'),
      api.get<NotifyChannelItem[]>('/governance/notifications')
    ])
    setCreds(cRes.data)
    setChannels(nRes.data)
    if (isAdmin) {
      const uRes = await api.get<User[]>('/auth/users')
      setUsers(uRes.data)
    }
  }

  useEffect(() => {
    loadAll()
  }, [isAdmin])

  const onCreateCred = async (values: any) => {
    await api.post('/credentials', values)
    message.success('SSH 凭据已加密保存')
    setCredOpen(false)
    credForm.resetFields()
    await loadAll()
  }

  const onCreateChannel = async (values: any) => {
    await api.post('/governance/notifications', { ...values, enabled: true })
    message.success('告警渠道已添加')
    setChOpen(false)
    chForm.resetFields()
    await loadAll()
  }

  const onCreateUser = async (values: any) => {
    await api.post('/auth/users', values)
    message.success('用户账号已创建')
    setUserOpen(false)
    userForm.resetFields()
    await loadAll()
  }

  return (
    <Card size="small" bordered={false}>
      <Tabs
        items={[
          {
            key: 'creds',
            label: `SSH 凭据 (${creds.length})`,
            children: (
              <div className="space-y-3">
                {canWrite && (
                  <div className="flex justify-end">
                    <Button
                      type="primary"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => setCredOpen(true)}
                    >
                      新建凭据
                    </Button>
                  </div>
                )}
                <Table<CredentialItem>
                  rowKey="id"
                  size="small"
                  pagination={false}
                  dataSource={creds}
                  columns={[
                    { title: '凭据名称', dataIndex: 'name' },
                    {
                      title: '类型',
                      dataIndex: 'cred_type',
                      render: (v: string) => <Tag>{v}</Tag>
                    },
                    {
                      title: '账号',
                      dataIndex: 'username',
                      render: (v: string) => <span className="font-mono text-xs">{v}</span>
                    },
                    {
                      title: '密钥状态',
                      render: () => <Badge status="success" text="已加密托管" />
                    },
                    {
                      title: '操作',
                      align: 'right',
                      render: (_, r) =>
                        canWrite && (
                          <Popconfirm
                            title="确认删除此凭据？"
                            onConfirm={async () => {
                              await api.delete(`/credentials/${r.id}`)
                              message.success('已删除')
                              await loadAll()
                            }}
                          >
                            <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        )
                    }
                  ]}
                />
              </div>
            )
          },
          {
            key: 'notify',
            label: `告警通知 (${channels.length})`,
            children: (
              <div className="space-y-3">
                {isAdmin && (
                  <div className="flex justify-end">
                    <Button
                      type="primary"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => setChOpen(true)}
                    >
                      新建通知渠道
                    </Button>
                  </div>
                )}
                <Table<NotifyChannelItem>
                  rowKey="id"
                  size="small"
                  pagination={false}
                  dataSource={channels}
                  columns={[
                    { title: '渠道名称', dataIndex: 'name' },
                    {
                      title: '类型',
                      dataIndex: 'channel_type',
                      render: (v: string) => <Tag color="blue">{v}</Tag>
                    },
                    {
                      title: '脱敏地址',
                      dataIndex: 'masked_url',
                      render: (v: string) => <span className="font-mono text-xs">{v}</span>
                    },
                    {
                      title: '操作',
                      align: 'right',
                      render: (_, r) =>
                        isAdmin && (
                          <Space>
                            <Button
                              type="link"
                              size="small"
                              onClick={async () => {
                                await api.post(`/governance/notifications/${r.id}/test`)
                                message.success('测试告警已发送')
                              }}
                            >
                              发送测试
                            </Button>
                            <Popconfirm
                              title="确认删除该告警渠道？"
                              onConfirm={async () => {
                                await api.delete(`/governance/notifications/${r.id}`)
                                await loadAll()
                              }}
                            >
                              <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                            </Popconfirm>
                          </Space>
                        )
                    }
                  ]}
                />
              </div>
            )
          },
          ...(isAdmin
            ? [
                {
                  key: 'users',
                  label: `账号与角色 (${users.length})`,
                  children: (
                    <div className="space-y-3">
                      <div className="flex justify-end">
                        <Button
                          type="primary"
                          size="small"
                          icon={<PlusOutlined />}
                          onClick={() => setUserOpen(true)}
                        >
                          新建账号
                        </Button>
                      </div>
                      <Table<User>
                        rowKey="id"
                        size="small"
                        pagination={false}
                        dataSource={users}
                        columns={[
                          { title: '用户名', dataIndex: 'username' },
                          { title: '姓名', dataIndex: 'display_name' },
                          {
                            title: '角色',
                            dataIndex: 'role',
                            render: (v: string) => (
                              <Tag color={v === 'admin' ? 'red' : v === 'operator' ? 'blue' : 'default'}>
                                {v}
                              </Tag>
                            )
                          },
                          {
                            title: '状态',
                            dataIndex: 'is_active',
                            render: (v: boolean, r) => (
                              <Switch
                                size="small"
                                checked={v}
                                onChange={async () => {
                                  await api.put(`/auth/users/${r.id}`, { is_active: !r.is_active })
                                  await loadAll()
                                }}
                              />
                            )
                          }
                        ]}
                      />
                    </div>
                  )
                }
              ]
            : [])
        ]}
      />

      <Drawer
        title="新建 SSH 凭据"
        width={440}
        open={credOpen}
        onClose={() => setCredOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setCredOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => credForm.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form
          form={credForm}
          layout="vertical"
          initialValues={{ cred_type: 'ssh_password', username: 'root' }}
          onFinish={onCreateCred}
        >
          <Form.Item label="凭据名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="类型" name="cred_type">
            <Select
              options={[
                { value: 'ssh_password', label: 'SSH 密码' },
                { value: 'ssh_key', label: 'SSH 私钥' }
              ]}
            />
          </Form.Item>
          <Form.Item label="用户名" name="username">
            <Input />
          </Form.Item>
          <Form.Item label={credType === 'ssh_key' ? '私钥文本' : '登录密码'} name="secret" rules={[{ required: true }]}>
            {credType === 'ssh_key' ? <Input.TextArea rows={5} /> : <Input.Password />}
          </Form.Item>
          <Form.Item label="备注" name="description">
            <Input />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title="新建告警通知渠道"
        width={440}
        open={chOpen}
        onClose={() => setChOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setChOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => chForm.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form
          form={chForm}
          layout="vertical"
          initialValues={{ channel_type: 'wecom' }}
          onFinish={onCreateChannel}
        >
          <Form.Item label="渠道名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="平台类型" name="channel_type">
            <Select
              options={[
                { value: 'wecom', label: '企业微信' },
                { value: 'dingtalk', label: '钉钉' },
                { value: 'feishu', label: '飞书' },
                { value: 'webhook', label: '通用 Webhook' }
              ]}
            />
          </Form.Item>
          <Form.Item label="Webhook 地址" name="webhook_url" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title="新建用户账号"
        width={440}
        open={userOpen}
        onClose={() => setUserOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setUserOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => userForm.submit()}>
              创建
            </Button>
          </Space>
        }
      >
        <Form
          form={userForm}
          layout="vertical"
          initialValues={{ role: 'operator' }}
          onFinish={onCreateUser}
        >
          <Form.Item label="登录账号" name="username" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="显示姓名" name="display_name">
            <Input />
          </Form.Item>
          <Form.Item label="初始密码" name="password" rules={[{ required: true, min: 6 }]}>
            <Input.Password />
          </Form.Item>
          <Form.Item label="角色权限" name="role">
            <Select
              options={[
                { value: 'operator', label: '运维操作员' },
                { value: 'viewer', label: '只读观察员' },
                { value: 'admin', label: '系统管理员' }
              ]}
            />
          </Form.Item>
        </Form>
      </Drawer>
    </Card>
  )
}
