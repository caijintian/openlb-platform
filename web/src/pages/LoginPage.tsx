import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { LockOutlined, UserOutlined } from '@ant-design/icons'
import { Alert, Button, Form, Input } from 'antd'
import { useAuth } from '../context/AuthContext'

export const LoginPage: React.FC = () => {
  const { login } = useAuth()
  const navigate = useNavigate()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const onFinish = async (values: { username: string; password: string }) => {
    setError('')
    setLoading(true)
    try {
      await login(values.username.trim(), values.password)
      navigate('/')
    } catch (err: any) {
      setError(err?.response?.data?.detail || '用户名或密码不正确')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="flex min-h-screen bg-[#f2f3f5]">
      <div className="hidden w-[420px] flex-col justify-between bg-[#0f172a] p-10 text-white lg:flex">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded bg-[#1677ff] text-xs font-bold">
            OL
          </div>
          <span className="text-base font-semibold tracking-tight">OpenLB</span>
        </div>

        <div className="space-y-4">
          <div className="text-2xl font-semibold leading-snug">
            HAProxy 与 Nginx
            <br />
            统一负载均衡控制台
          </div>
          <div className="space-y-2 text-xs text-slate-400">
            <div>四层与七层多实例集群统一纳管</div>
            <div>后端服务器平滑排空、动态调权与备机先行发布</div>
            <div>Keepalived 高可用状态追踪与跨引擎证书同步</div>
          </div>
        </div>

        <div className="font-mono text-[11px] text-slate-500">OpenLB Control Plane v1.0</div>
      </div>

      <div className="flex flex-1 items-center justify-center p-6">
        <div className="w-full max-w-[380px] rounded bg-white p-8 shadow-sm ring-1 ring-[#e5e6eb]">
          <div className="mb-6 text-lg font-semibold text-[#1d2129]">账号登录</div>

          {error && (
            <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />
          )}

          <Form layout="vertical" onFinish={onFinish} requiredMark={false}>
            <Form.Item
              label="用户名"
              name="username"
              rules={[{ required: true, message: '请填写用户名' }]}
            >
              <Input prefix={<UserOutlined className="text-[#86909c]" />} size="large" />
            </Form.Item>

            <Form.Item
              label="密码"
              name="password"
              rules={[{ required: true, message: '请填写密码' }]}
            >
              <Input.Password prefix={<LockOutlined className="text-[#86909c]" />} size="large" />
            </Form.Item>

            <Form.Item style={{ marginBottom: 0, marginTop: 24 }}>
              <Button type="primary" htmlType="submit" size="large" block loading={loading}>
                登录控制台
              </Button>
            </Form.Item>
          </Form>
        </div>
      </div>
    </div>
  )
}
