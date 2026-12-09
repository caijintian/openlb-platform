import React, { useEffect, useState } from 'react'
import { DeleteOutlined, PlusOutlined, SafetyCertificateOutlined, SendOutlined } from '@ant-design/icons'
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
  Table,
  Tag
} from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { SSLCertificateItem } from '../types'

export const CertificatesPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { canWrite } = useAuth()
  const { clusters } = useCluster()
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [uploadOpen, setUploadOpen] = useState(false)
  const [selfOpen, setSelfOpen] = useState(false)
  const [syncCert, setSyncCert] = useState<SSLCertificateItem | null>(null)
  const [syncClusterId, setSyncClusterId] = useState<number | undefined>(undefined)
  const [syncOutput, setSyncOutput] = useState('')

  const [uploadForm] = Form.useForm()
  const [selfForm] = Form.useForm()

  const loadCerts = async () => {
    const res = await api.get<SSLCertificateItem[]>('/certificates')
    setCerts(res.data)
  }

  useEffect(() => {
    loadCerts()
  }, [])

  const onUpload = async (values: any) => {
    await api.post('/certificates/upload', values)
    message.success('证书已加密入库')
    setUploadOpen(false)
    uploadForm.resetFields()
    await loadCerts()
  }

  const onSelfSigned = async (values: any) => {
    await api.post('/certificates/self-signed', values)
    message.success('自签证书已生成')
    setSelfOpen(false)
    selfForm.resetFields()
    await loadCerts()
  }

  const onSyncCluster = async () => {
    if (!syncCert || !syncClusterId) return
    const res = await api.post(`/certificates/${syncCert.id}/sync/${syncClusterId}`)
    setSyncOutput(JSON.stringify(res.data, null, 2))
    setSyncCert(null)
    message.success('证书分发任务已执行')
  }

  const onDelete = async (id: number) => {
    await api.delete(`/certificates/${id}`)
    message.success('证书已删除')
    await loadCerts()
  }

  return (
    <div className="space-y-4">
      <Card
        size="small"
        bordered={false}
        title="SSL 证书列表"
        extra={
          canWrite && (
            <Space>
              <Button
                size="small"
                icon={<SafetyCertificateOutlined />}
                onClick={() => setSelfOpen(true)}
              >
                签发自签证书
              </Button>
              <Button
                type="primary"
                size="small"
                icon={<PlusOutlined />}
                onClick={() => setUploadOpen(true)}
              >
                上传证书
              </Button>
            </Space>
          )
        }
      >
        <Table<SSLCertificateItem>
          rowKey="id"
          size="middle"
          pagination={false}
          dataSource={certs}
          columns={[
            {
              title: '证书名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-medium text-[#1d2129]">{v}</span>
            },
            {
              title: '绑定域名',
              dataIndex: 'domains',
              render: (v: string) => <span className="font-mono text-xs text-[#1677ff]">{v}</span>
            },
            { title: '颁发机构', dataIndex: 'issuer' },
            {
              title: '有效期至',
              dataIndex: 'not_after',
              render: (v: string | null) => (
                <span className="font-mono text-xs">{v ? v.slice(0, 10) : '-'}</span>
              )
            },
            {
              title: '剩余天数',
              dataIndex: 'days_remaining',
              render: (d: number | null) =>
                d !== null ? (
                  <Tag color={d <= 30 ? 'error' : 'success'}>{d} 天</Tag>
                ) : (
                  '-'
                )
            },
            {
              title: '来源',
              dataIndex: 'source',
              render: (v: string) => <Tag>{v}</Tag>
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
                      icon={<SendOutlined />}
                      onClick={() => {
                        setSyncCert(r)
                        setSyncClusterId(clusters[0]?.id)
                      }}
                    >
                      下发实例
                    </Button>
                    <Popconfirm title="确认删除该证书？" onConfirm={() => onDelete(r.id)}>
                      <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  </Space>
                )
            }
          ]}
        />
      </Card>

      {syncOutput && (
        <Card
          size="small"
          bordered={false}
          title="证书同步回执"
          extra={
            <Button type="link" size="small" onClick={() => setSyncOutput('')}>
              关闭
            </Button>
          }
        >
          <pre className="code-viewer m-0 p-3">{syncOutput}</pre>
        </Card>
      )}

      <Drawer
        title="上传 PEM 证书"
        width={520}
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setUploadOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => uploadForm.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form form={uploadForm} layout="vertical" onFinish={onUpload}>
          <Form.Item label="证书名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="证书内容" name="cert_pem" rules={[{ required: true }]}>
            <Input.TextArea rows={5} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </Form.Item>
          <Form.Item label="私钥内容" name="key_pem" rules={[{ required: true }]}>
            <Input.TextArea rows={5} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </Form.Item>
          <Form.Item label="中间证书链" name="chain_pem">
            <Input.TextArea rows={3} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title="签发测试自签证书"
        width={440}
        open={selfOpen}
        onClose={() => setSelfOpen(false)}
        extra={
          <Space>
            <Button onClick={() => setSelfOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => selfForm.submit()}>
              生成
            </Button>
          </Space>
        }
      >
        <Form
          form={selfForm}
          layout="vertical"
          initialValues={{ valid_days: 365 }}
          onFinish={onSelfSigned}
        >
          <Form.Item label="证书名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="主域名" name="common_name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="附加备用域名" name="san_domains">
            <Input />
          </Form.Item>
          <Form.Item label="有效天数" name="valid_days">
            <InputNumber min={7} max={3650} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title={syncCert ? `下发证书 · ${syncCert.name}` : '下发证书'}
        width={420}
        open={syncCert !== null}
        onClose={() => setSyncCert(null)}
        extra={
          <Space>
            <Button onClick={() => setSyncCert(null)}>取消</Button>
            <Button type="primary" onClick={onSyncCluster}>
              立即下发
            </Button>
          </Space>
        }
      >
        <Form layout="vertical">
          <Form.Item label="目标负载均衡实例">
            <Select
              value={syncClusterId}
              onChange={(val) => setSyncClusterId(val)}
              options={clusters.map((cl) => ({
                value: cl.id,
                label: `${cl.name} (${cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx'})`
              }))}
            />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
