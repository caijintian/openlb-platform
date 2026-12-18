import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  DownloadOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SendOutlined,
  ThunderboltOutlined,
  UploadOutlined
} from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Switch,
  Table,
  Tabs
} from 'antd'
import { api } from '../api/client'
import { SoftTag, type SoftTone } from '../components/skyline/CloudBadges'
import { SkylineCodeDiff } from '../components/skyline/SkylineCodeDiff'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { SSLCertificateItem } from '../types'

const SOURCE_META: Record<string, { label: string; tone: SoftTone }> = {
  quick_issued: { label: '一键签发', tone: 'blue' },
  self_signed: { label: '自定义签发', tone: 'purple' },
  upload: { label: '文件上传', tone: 'green' },
  manual: { label: '文本导入', tone: 'slate' }
}

export const CertificatesPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canWrite = hasPerm('cert:manage')
  const { allClusters } = useCluster()
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [loading, setLoading] = useState(false)
  const [sourceTab, setSourceTab] = useState<'all' | 'quick_issued' | 'upload' | 'self_signed'>('all')
  const [keyword, setKeyword] = useState('')

  // Quick One-Click Issue Modal
  const [quickOpen, setQuickOpen] = useState(false)
  const [quickMode, setQuickMode] = useState<'cluster' | 'domain'>('cluster')
  const [quickIssuing, setQuickIssuing] = useState(false)
  const [quickForm] = Form.useForm()

  // Upload Drawer (Tab 1: File attachment upload, Tab 2: PEM paste)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadTab, setUploadTab] = useState<'file' | 'paste'>('file')
  const [uploading, setUploading] = useState(false)
  const [certFile, setCertFile] = useState<File | null>(null)
  const [keyFile, setKeyFile] = useState<File | null>(null)
  const [chainFile, setChainFile] = useState<File | null>(null)
  const [fileCertName, setFileCertName] = useState('')
  const certInputRef = useRef<HTMLInputElement | null>(null)
  const keyInputRef = useRef<HTMLInputElement | null>(null)
  const chainInputRef = useRef<HTMLInputElement | null>(null)
  const [pasteForm] = Form.useForm()

  // Custom Advanced Self-Signed Drawer
  const [selfOpen, setSelfOpen] = useState(false)
  const [selfForm] = Form.useForm()

  // Sync to Cluster Modal
  const [syncCert, setSyncCert] = useState<SSLCertificateItem | null>(null)
  const [syncClusterId, setSyncClusterId] = useState<number | undefined>(undefined)
  const [syncOutput, setSyncOutput] = useState('')

  const loadCerts = async () => {
    setLoading(true)
    try {
      const res = await api.get<SSLCertificateItem[]>('/certificates')
      setCerts(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCerts()
  }, [])

  const certStats = useMemo(() => {
    const total = certs.length
    const expiring = certs.filter((c) => c.days_remaining !== null && c.days_remaining <= 30).length
    const valid = total - expiring
    const quickCnt = certs.filter((c) => c.source === 'quick_issued').length
    const uploadCnt = certs.filter((c) => c.source === 'upload' || c.source === 'manual').length
    const customCnt = certs.filter((c) => c.source === 'self_signed').length
    return { total, valid, expiring, quickCnt, uploadCnt, customCnt }
  }, [certs])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return certs.filter((c) => {
      if (sourceTab !== 'all') {
        if (sourceTab === 'upload') {
          if (c.source !== 'upload' && c.source !== 'manual') return false
        } else if (c.source !== sourceTab) {
          return false
        }
      }
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        (c.domains || '').toLowerCase().includes(kw) ||
        (c.issuer || '').toLowerCase().includes(kw)
      )
    })
  }, [certs, sourceTab, keyword])

  const openQuickModal = () => {
    const defaultMode = allClusters.length > 0 ? 'cluster' : 'domain'
    setQuickMode(defaultMode)
    quickForm.resetFields()
    quickForm.setFieldsValue({
      cluster_id: allClusters[0]?.id,
      domain_or_ip: '',
      auto_sync: allClusters.length > 0
    })
    setQuickOpen(true)
  }

  const handleQuickIssue = async () => {
    const values = await quickForm.validateFields()
    setQuickIssuing(true)
    try {
      const payload: Record<string, any> = {
        valid_days: 3650
      }
      if (quickMode === 'cluster') {
        payload.cluster_id = values.cluster_id || null
        payload.auto_sync = Boolean(values.auto_sync && values.cluster_id)
      } else {
        payload.domain_or_ip = (values.domain_or_ip || '').trim()
        payload.cluster_id = values.sync_cluster_id || null
        payload.auto_sync = Boolean(values.sync_cluster_id)
      }

      const res = await api.post<any>('/certificates/quick-issue', payload)
      if (res.data.sync_result) {
        setSyncOutput(JSON.stringify(res.data.sync_result, null, 2))
        message.success(`已一键签发证书 ${res.data.name} 并同步至实例节点`)
      } else {
        message.success(`已一键签发 10 年期证书：${res.data.name}`)
      }
      setQuickOpen(false)
      await loadCerts()
    } finally {
      setQuickIssuing(false)
    }
  }

  const openUploadDrawer = () => {
    setCertFile(null)
    setKeyFile(null)
    setChainFile(null)
    setFileCertName('')
    pasteForm.resetFields()
    setUploadTab('file')
    setUploadOpen(true)
  }

  const handleUploadSubmit = async () => {
    if (uploadTab === 'file') {
      if (!certFile) {
        message.warning('请选择证书文件 (.crt / .pem / .cer)')
        return
      }
      setUploading(true)
      try {
        const fd = new FormData()
        fd.append('cert_file', certFile)
        if (keyFile) fd.append('key_file', keyFile)
        if (chainFile) fd.append('chain_file', chainFile)
        fd.append('name', fileCertName.trim())
        await api.post('/certificates/upload-file', fd, {
          headers: { 'Content-Type': 'multipart/form-data' }
        })
        message.success('SSL 证书文件已上传并加密入库')
        setUploadOpen(false)
        await loadCerts()
      } finally {
        setUploading(false)
      }
    } else {
      const values = await pasteForm.validateFields()
      setUploading(true)
      try {
        await api.post('/certificates/upload', values)
        message.success('SSL 证书文本已加密入库')
        setUploadOpen(false)
        pasteForm.resetFields()
        await loadCerts()
      } finally {
        setUploading(false)
      }
    }
  }

  const onSelfSigned = async (values: any) => {
    await api.post('/certificates/self-signed', values)
    message.success('自定义证书已签发')
    setSelfOpen(false)
    selfForm.resetFields()
    await loadCerts()
  }

  const onSyncCluster = async () => {
    if (!syncCert || !syncClusterId) return
    const res = await api.post(`/certificates/${syncCert.id}/sync/${syncClusterId}`)
    setSyncOutput(JSON.stringify(res.data, null, 2))
    setSyncCert(null)
    message.success('证书已转换格式并分发至实例节点')
  }

  const handleDownload = async (cert: SSLCertificateItem, kind: 'combined' | 'crt' | 'key') => {
    const res = await api.get<string>(`/certificates/${cert.id}/download`, {
      params: { kind },
      responseType: 'blob' as any
    })
    const ext = kind === 'crt' ? 'crt' : kind === 'key' ? 'key' : 'pem'
    const url = window.URL.createObjectURL(new Blob([res.data]))
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `${cert.name}.${ext}`)
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.URL.revokeObjectURL(url)
  }

  const onDelete = async (id: number) => {
    await api.delete(`/certificates/${id}`)
    message.success('证书已删除')
    await loadCerts()
  }

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">SSL 证书管理</h1>
          <SoftTag tone="blue">共 {certStats.total} 张证书</SoftTag>
        </div>
        {canWrite && (
          <Space size={8} wrap>
            <Button
              className="sky-btn-outline"
              icon={<SafetyCertificateOutlined />}
              onClick={() => {
                selfForm.resetFields()
                selfForm.setFieldsValue({ valid_days: 3650 })
                setSelfOpen(true)
              }}
            >
              高级自定义签发
            </Button>
            <Button
              className="sky-btn-outline"
              icon={<UploadOutlined />}
              onClick={openUploadDrawer}
            >
              上传证书文件
            </Button>
            <Button type="primary" icon={<ThunderboltOutlined />} onClick={openQuickModal}>
              一键签发证书
            </Button>
          </Space>
        )}
      </div>

      {/* Scheme A: 4 Clean KPI Cards */}
      <div className="alb-kpi-grid">
        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>托管证书总数</span>
            <SoftTag tone="blue">统一托管</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {certStats.total}
            <span className="text-[12px] font-normal text-[#86909c]">张 X.509 证书</span>
          </div>
          <div className="alb-kpi-sub">
            <span>自动兼容 HAProxy 与 Nginx</span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>证书有效状态</span>
            <SoftTag tone={certStats.expiring > 0 ? 'amber' : 'green'}>
              {certStats.expiring > 0 ? '存在临期' : '全部有效'}
            </SoftTag>
          </div>
          <div className="alb-kpi-val mono-num text-[#009a29]">
            {certStats.valid}
            <span className="text-[12px] font-normal text-[#86909c]">/ {certStats.total} 健康有效</span>
          </div>
          <div className="alb-kpi-sub">
            <span className={certStats.expiring > 0 ? 'text-[#cb2634]' : ''}>
              30 天内临期 / 过期 <strong className="mono-num">{certStats.expiring}</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>平台签发证书</span>
            <SoftTag tone="purple">RSA-2048</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {certStats.quickCnt + certStats.customCnt}
            <span className="text-[12px] font-normal text-[#86909c]">张内置签发</span>
          </div>
          <div className="alb-kpi-sub">
            <span>
              一键签发 <strong className="mono-num text-[#1d2129]">{certStats.quickCnt}</strong>
            </span>
            <span>
              自定义 <strong className="mono-num text-[#1d2129]">{certStats.customCnt}</strong>
            </span>
          </div>
        </div>

        <div className="alb-kpi-card">
          <div className="alb-kpi-top">
            <span>外部上传证书</span>
            <SoftTag tone="green">AES-256 加密</SoftTag>
          </div>
          <div className="alb-kpi-val mono-num">
            {certStats.uploadCnt}
            <span className="text-[12px] font-normal text-[#86909c]">张上传托管</span>
          </div>
          <div className="alb-kpi-sub">
            <span>私钥落库加密存储，支持跨引擎分发</span>
          </div>
        </div>
      </div>

      <div className="sky-panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f6] px-4 py-3">
          <div className="alb-seg-group">
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'all' ? 'active' : ''}`}
              onClick={() => setSourceTab('all')}
            >
              全部证书 ({certStats.total})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'quick_issued' ? 'active' : ''}`}
              onClick={() => setSourceTab('quick_issued')}
            >
              一键签发 ({certStats.quickCnt})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'upload' ? 'active' : ''}`}
              onClick={() => setSourceTab('upload')}
            >
              外部上传 ({certStats.uploadCnt})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'self_signed' ? 'active' : ''}`}
              onClick={() => setSourceTab('self_signed')}
            >
              自定义签发 ({certStats.customCnt})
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
              onClick={loadCerts}
              title="刷新"
            />
          </div>
        </div>

        <Table<SSLCertificateItem>
          rowKey="id"
          loading={loading}
          scroll={{ x: 'max-content' }}
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            {
              title: '证书名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-semibold text-[#1d2129]">{v}</span>
            },
            {
              title: '绑定域名 / IP (SAN)',
              dataIndex: 'domains',
              render: (v: string) => <span className="mono-num text-[12px] text-[#0064c8]">{v}</span>
            },
            { title: '颁发机构', dataIndex: 'issuer', ellipsis: true },
            {
              title: '有效期至',
              dataIndex: 'not_after',
              width: 118,
              render: (v: string | null) => (
                <span className="mono-num text-[12px]">{v ? v.slice(0, 10) : '-'}</span>
              )
            },
            {
              title: '剩余有效期',
              dataIndex: 'days_remaining',
              width: 116,
              render: (d: number | null) =>
                d !== null ? (
                  <SkylineStatus
                    status={d <= 30 ? 'offline' : 'online'}
                    tone={d <= 30 ? 'error' : 'success'}
                    text={<span className="mono-num">{d} 天</span>}
                  />
                ) : (
                  '-'
                )
            },
            {
              title: '来源',
              dataIndex: 'source',
              width: 108,
              render: (v: string) => {
                const meta = SOURCE_META[v] || { label: v, tone: 'slate' as SoftTone }
                return <SoftTag tone={meta.tone}>{meta.label}</SoftTag>
              }
            },
            {
              title: '操作',
              width: 210,
              align: 'right',
              render: (_, r) =>
                canWrite && (
                  <div className="whitespace-nowrap">
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      icon={<SendOutlined />}
                      onClick={() => {
                        setSyncCert(r)
                        setSyncClusterId(allClusters[0]?.id)
                      }}
                    >
                      分发
                    </Button>
                    <span className="ali-sep">|</span>
                    <Dropdown
                      trigger={['click']}
                      menu={{
                        items: [
                          {
                            key: 'pem',
                            label: '下载合并证书 (.pem / HAProxy)',
                            onClick: () => handleDownload(r, 'combined')
                          },
                          {
                            key: 'crt',
                            label: '下载公钥证书 (.crt / Nginx)',
                            onClick: () => handleDownload(r, 'crt')
                          },
                          {
                            key: 'key',
                            label: '下载私钥文件 (.key)',
                            onClick: () => handleDownload(r, 'key')
                          }
                        ]
                      }}
                    >
                      <Button type="link" size="small" style={{ padding: 0 }} icon={<DownloadOutlined />}>
                        下载
                      </Button>
                    </Dropdown>
                    <span className="ali-sep">|</span>
                    <Popconfirm title="确认删除此 SSL 证书？" onConfirm={() => onDelete(r.id)}>
                      <Button type="link" size="small" danger style={{ padding: 0 }}>
                        删除
                      </Button>
                    </Popconfirm>
                  </div>
                )
            }
          ]}
        />
      </div>

      {syncOutput && (
        <SkylineCodeDiff title="证书节点分发回显" content={syncOutput} maxHeight={240} />
      )}

      {/* One-Click Fast Certificate Issuance Modal */}
      <Modal
        title="一键签发 SSL 证书"
        width={500}
        open={quickOpen}
        onCancel={() => setQuickOpen(false)}
        onOk={handleQuickIssue}
        confirmLoading={quickIssuing}
        okText="一键签发"
        cancelText="取消"
      >
        <div className="space-y-4 pt-2">
          <Radio.Group
            value={quickMode}
            onChange={(e) => setQuickMode(e.target.value)}
            optionType="button"
            buttonStyle="solid"
            options={[
              { value: 'cluster', label: '按实例全自动签发' },
              { value: 'domain', label: '按单个域名 / IP 一键签发' }
            ]}
          />

          <Form form={quickForm} layout="vertical">
            {quickMode === 'cluster' ? (
              <>
                <div className="mb-3 rounded-[3px] border border-[#e4e8f0] bg-[#f8fafc] px-3 py-2 text-[12px] text-[#525d6f]">
                  自动读取所选实例的 VIP 地址、节点 IP 与已配置的监听域名写入 X.509 SAN 扩展，默认生成 10 年期（3650 天）RSA-2048 证书，无需填写任何底层参数。
                </div>
                <Form.Item label="选择关联负载均衡实例（留空则生成通用内网证书）" name="cluster_id">
                  <Select
                    allowClear
                    options={allClusters.map((c) => ({
                      value: c.id,
                      label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}${
                        c.vip_address ? ` · VIP ${c.vip_address}` : ''
                      })`
                    }))}
                  />
                </Form.Item>
                {allClusters.length > 0 && (
                  <Form.Item
                    label="签发后立即自动转换格式并下发至该实例所有节点"
                    name="auto_sync"
                    valuePropName="checked"
                    style={{ marginBottom: 0 }}
                  >
                    <Switch size="small" />
                  </Form.Item>
                )}
              </>
            ) : (
              <>
                <div className="mb-3 rounded-[3px] border border-[#e4e8f0] bg-[#f8fafc] px-3 py-2 text-[12px] text-[#525d6f]">
                  输入域名（自动同时签发根域名与 *.泛域名）或虚拟 IP 地址，自动生成 10 年期证书并自动命名。
                </div>
                <Form.Item
                  label="域名或 IP 地址"
                  name="domain_or_ip"
                  rules={[{ required: true, message: '请输入域名或 IP 地址' }]}
                >
                  <Input className="mono-num" />
                </Form.Item>
                {allClusters.length > 0 && (
                  <Form.Item
                    label="签发后自动分发至实例（选填）"
                    name="sync_cluster_id"
                    style={{ marginBottom: 0 }}
                  >
                    <Select
                      allowClear
                      options={allClusters.map((c) => ({
                        value: c.id,
                        label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'})`
                      }))}
                    />
                  </Form.Item>
                )}
              </>
            )}
          </Form>
        </div>
      </Modal>

      {/* File Attachment Upload & PEM Paste Drawer */}
      <Drawer
        title="上传 SSL 证书"
        width={520}
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setUploadOpen(false)}>取消</Button>
            <Button type="primary" loading={uploading} onClick={handleUploadSubmit}>
              上传入库
            </Button>
          </Space>
        }
      >
        <Tabs
          activeKey={uploadTab}
          onChange={(k) => setUploadTab(k as 'file' | 'paste')}
          items={[
            {
              key: 'file',
              label: '本地证书文件上传',
              children: (
                <div className="space-y-4 pt-3">
                  <div>
                    <div className="mb-1.5 text-[12px] font-medium text-[#181d28]">
                      证书文件（支持 .crt / .pem / .cer / 合并 PEM）
                    </div>
                    <input
                      ref={certInputRef}
                      type="file"
                      accept=".crt,.pem,.cer,.cert"
                      className="hidden"
                      onChange={(e) => setCertFile(e.target.files?.[0] || null)}
                    />
                    <div className="flex items-center gap-2.5 rounded-[3px] border border-dashed border-[#c5d0e0] bg-[#fafbfd] p-3">
                      <Button
                        icon={<FolderOpenOutlined />}
                        onClick={() => certInputRef.current?.click()}
                      >
                        选择证书文件
                      </Button>
                      <span className="mono-num truncate text-[12px] text-[#4e5969]">
                        {certFile ? certFile.name : '未选择文件'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12px] font-medium text-[#181d28]">
                      私钥文件（支持 .key / .pem；若上方已选合并 PEM 可免传）
                    </div>
                    <input
                      ref={keyInputRef}
                      type="file"
                      accept=".key,.pem"
                      className="hidden"
                      onChange={(e) => setKeyFile(e.target.files?.[0] || null)}
                    />
                    <div className="flex items-center gap-2.5 rounded-[3px] border border-dashed border-[#c5d0e0] bg-[#fafbfd] p-3">
                      <Button
                        icon={<FolderOpenOutlined />}
                        onClick={() => keyInputRef.current?.click()}
                      >
                        选择私钥文件
                      </Button>
                      <span className="mono-num truncate text-[12px] text-[#4e5969]">
                        {keyFile ? keyFile.name : '未选择文件'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12px] font-medium text-[#181d28]">
                      中间证书链文件（选填，支持 .pem / .ca-bundle / .crt）
                    </div>
                    <input
                      ref={chainInputRef}
                      type="file"
                      accept=".pem,.crt,.cer,.ca-bundle"
                      className="hidden"
                      onChange={(e) => setChainFile(e.target.files?.[0] || null)}
                    />
                    <div className="flex items-center gap-2.5 rounded-[3px] border border-dashed border-[#c5d0e0] bg-[#fafbfd] p-3">
                      <Button
                        icon={<FolderOpenOutlined />}
                        onClick={() => chainInputRef.current?.click()}
                      >
                        选择证书链文件
                      </Button>
                      <span className="mono-num truncate text-[12px] text-[#4e5969]">
                        {chainFile ? chainFile.name : '未选择文件'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12px] font-medium text-[#181d28]">
                      证书名称（选填，留空自动按证书域名识别命名）
                    </div>
                    <Input value={fileCertName} onChange={(e) => setFileCertName(e.target.value)} />
                  </div>
                </div>
              )
            },
            {
              key: 'paste',
              label: 'PEM 文本粘贴',
              children: (
                <Form form={pasteForm} layout="vertical" className="pt-3">
                  <Form.Item label="证书名称" name="name" rules={[{ required: true }]}>
                    <Input />
                  </Form.Item>
                  <Form.Item
                    label="证书公钥内容 (PEM)"
                    name="cert_pem"
                    rules={[{ required: true }]}
                  >
                    <Input.TextArea rows={7} className="mono-num" />
                  </Form.Item>
                  <Form.Item
                    label="私钥内容 (PEM)"
                    name="key_pem"
                    rules={[{ required: true }]}
                  >
                    <Input.TextArea rows={7} className="mono-num" />
                  </Form.Item>
                </Form>
              )
            }
          ]}
        />
      </Drawer>

      {/* Advanced Custom Self-Signed Drawer */}
      <Drawer
        title="高级自定义签发证书"
        width={460}
        open={selfOpen}
        onClose={() => setSelfOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setSelfOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => selfForm.submit()}>
              立即签发
            </Button>
          </Space>
        }
      >
        <Form form={selfForm} layout="vertical" onFinish={onSelfSigned}>
          <Form.Item label="证书名称（选填）" name="name">
            <Input />
          </Form.Item>
          <Form.Item label="主域名或 IP (CN)" name="common_name" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="附加域名或 IP (SAN，逗号分隔)" name="san_domains">
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="有效天数" name="valid_days" rules={[{ required: true }]}>
            <InputNumber min={7} max={3650} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Drawer>

      {/* Distribute Certificate to Cluster Modal */}
      <Modal
        title={syncCert ? `分发证书至实例：${syncCert.name}` : '分发证书'}
        width={420}
        open={syncCert !== null}
        onCancel={() => setSyncCert(null)}
        onOk={onSyncCluster}
        okText="立即同步"
        cancelText="取消"
      >
        <div className="space-y-3 py-2">
          <div className="text-[12px] text-[#5c6470]">
            自动按目标引擎格式转换（Nginx 拆分 fullchain/privkey，HAProxy 合并 combined.pem）。
          </div>
          <Select
            style={{ width: '100%' }}
            value={syncClusterId}
            onChange={(v) => setSyncClusterId(v)}
            options={allClusters.map((c) => ({
              value: c.id,
              label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'})`
            }))}
          />
        </div>
      </Modal>
    </div>
  )
}
