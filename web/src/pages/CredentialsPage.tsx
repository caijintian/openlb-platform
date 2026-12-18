import React, { useEffect, useMemo, useState } from 'react'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Drawer, Form, Input, Popconfirm, Select, Space, Table } from 'antd'
import { api } from '../api/client'
import { InlineDotStatus, SoftTag } from '../components/skyline/CloudBadges'
import { useAuth } from '../context/AuthContext'
import type { CredentialItem } from '../types'

export const CredentialsPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canManageCred = hasPerm('cred:manage')
  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [loading, setLoading] = useState(false)
  const [typeTab, setTypeTab] = useState<'all' | 'ssh_password' | 'ssh_key'>('all')
  const [keyword, setKeyword] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [form] = Form.useForm()
  const credType = Form.useWatch('cred_type', form) || 'ssh_password'

  const loadCreds = async () => {
    setLoading(true)
    try {
      const res = await api.get<CredentialItem[]>('/credentials')
      setCreds(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCreds()
  }, [])

  const stats = useMemo(() => {
    const pwdCount = creds.filter((c) => c.cred_type === 'ssh_password').length
    const keyCount = creds.filter((c) => c.cred_type === 'ssh_key').length
    return { total: creds.length, pwdCount, keyCount }
  }, [creds])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return creds.filter((c) => {
      if (typeTab !== 'all' && c.cred_type !== typeTab) return false
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        c.username.toLowerCase().includes(kw) ||
        (c.description || '').toLowerCase().includes(kw)
      )
    })
  }, [creds, typeTab, keyword])

  const handleCreate = async (values: any) => {
    await api.post('/credentials', values)
    message.success('SSH 凭据已加密保存')
    setDrawerOpen(false)
    form.resetFields()
    await loadCreds()
  }

  const handleDelete = async (id: number) => {
    await api.delete(`/credentials/${id}`)
    message.success('凭据已删除')
    await loadCreds()
  }

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">SSH 凭据库</h1>
          <SoftTag tone="blue">共 {stats.total} 条凭据</SoftTag>
        </div>
        {canManageCred && (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              form.resetFields()
              form.setFieldsValue({ cred_type: 'ssh_password', username: 'root' })
              setDrawerOpen(true)
            }}
          >
            新建凭据
          </Button>
        )}
      </div>

      {/* Scheme A: 3 Clean Summary Cards */}
      <div className="alb-kpi-grid-3">
        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>托管凭据总数</span>
            <SoftTag tone="blue">免密复用</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.total}
            <span className="text-[12px] font-normal text-[#86909c]">套认证凭据</span>
          </div>
          <div className="alb-kpi-sub">
            <span>接入计算节点时可直接引用，无需重复明文输入</span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>认证方式分布</span>
            <SoftTag tone="purple">SSHv2</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {stats.pwdCount}
            <span className="text-[12px] font-normal text-[#86909c]">
              密码 · {stats.keyCount} 私钥
            </span>
          </div>
          <div className="alb-kpi-sub">
            <span>支持密码直连与 RSA / Ed25519 私钥</span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>密文存储状态</span>
            <SoftTag tone="green">安全托管</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num" style={{ fontSize: 16, paddingTop: 4 }}>
            AES-256-GCM
          </div>
          <div className="alb-kpi-sub">
            <span>独立随机数加密落盘，前端接口永不回传明文</span>
          </div>
        </div>
      </div>

      <div className="sky-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f6] px-4 py-3">
          <div className="alb-seg-group">
            <button
              type="button"
              className={`alb-seg-btn ${typeTab === 'all' ? 'active' : ''}`}
              onClick={() => setTypeTab('all')}
            >
              全部凭据 ({stats.total})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${typeTab === 'ssh_password' ? 'active' : ''}`}
              onClick={() => setTypeTab('ssh_password')}
            >
              SSH 密码 ({stats.pwdCount})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${typeTab === 'ssh_key' ? 'active' : ''}`}
              onClick={() => setTypeTab('ssh_key')}
            >
              SSH 私钥 ({stats.keyCount})
            </button>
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
              onClick={loadCreds}
              title="刷新"
            />
          </div>
        </div>

        <Table<CredentialItem>
          rowKey="id"
          loading={loading}
          scroll={{ x: 'max-content' }}
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            {
              title: '凭据名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-semibold text-[#1d2129]">{v}</span>
            },
            {
              title: '认证类型',
              dataIndex: 'cred_type',
              width: 130,
              render: (v: string) => (
                <SoftTag tone={v === 'ssh_key' ? 'purple' : 'blue'}>
                  {v === 'ssh_key' ? 'SSH 私钥' : 'SSH 密码'}
                </SoftTag>
              )
            },
            {
              title: '登录用户名',
              dataIndex: 'username',
              width: 140,
              render: (v: string) => <span className="mono-num text-[12px] text-[#1d2129]">{v}</span>
            },
            {
              title: '密文托管',
              width: 145,
              render: () => <InlineDotStatus active={true} activeText="AES-256 加密" />
            },
            {
              title: '备注',
              dataIndex: 'description',
              ellipsis: true,
              render: (v: string) => <span className="text-[12px] text-[#647084]">{v || '-'}</span>
            },
            {
              title: '创建人',
              dataIndex: 'created_by',
              width: 110,
              render: (v: string) => <span className="mono-num text-[12px] text-[#4e5969]">{v}</span>
            },
            {
              title: '操作',
              width: 90,
              align: 'right',
              render: (_, r) =>
                canManageCred && (
                  <Popconfirm title="确认删除此 SSH 凭据？" onConfirm={() => handleDelete(r.id)}>
                    <Button type="link" size="small" danger style={{ padding: 0 }}>
                      删除
                    </Button>
                  </Popconfirm>
                )
            }
          ]}
        />
      </div>

      <Drawer
        title="新建 SSH 凭据"
        width={460}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => form.submit()}>
              保存凭据
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleCreate}>
          <Form.Item label="凭据名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="凭据类型" name="cred_type" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'ssh_password', label: 'SSH 密码' },
                { value: 'ssh_key', label: 'SSH 私钥' }
              ]}
            />
          </Form.Item>
          <Form.Item label="SSH 用户名" name="username" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item
            label={credType === 'ssh_key' ? '私钥文本' : '登录密码'}
            name="secret"
            rules={[{ required: true }]}
          >
            {credType === 'ssh_key' ? (
              <Input.TextArea rows={6} className="mono-num" />
            ) : (
              <Input.Password />
            )}
          </Form.Item>
          <Form.Item label="备注说明" name="description">
            <Input />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
