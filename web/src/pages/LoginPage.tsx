import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, Form, Input } from 'antd'
import { OpenLBMark } from '../components/Layout'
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
      navigate('/monitor')
    } catch (err: any) {
      const detail = err?.response?.data?.detail
      if (detail === 'Invalid username or password') {
        setError('用户名或密码错误')
      } else {
        setError(detail || '用户名或密码错误')
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="skyline-login-bg flex min-h-screen flex-col items-center justify-center p-6">
      <div className="w-full max-w-[368px] rounded-[4px] border border-[#e3e8f0] bg-white p-8 shadow-[0_6px_20px_rgba(15,23,42,0.04)]">
        <div className="mb-7 flex items-center gap-2.5">
          <OpenLBMark size={24} />
          <span className="text-[17px] font-semibold tracking-tight text-[#181d28]">OpenLB</span>
        </div>

        {error && (
          <div className="mb-4 rounded-[3px] border border-[#fecdd3] bg-[#fff1f2] px-3 py-2 text-[12px] text-[#be123c]">
            {error}
          </div>
        )}

        <Form layout="vertical" onFinish={onFinish} requiredMark={false}>
          <Form.Item
            label={<span className="text-[12px] font-medium text-[#4e5969]">用户名</span>}
            name="username"
            rules={[{ required: true, message: '请输入用户名' }]}
            style={{ marginBottom: 16 }}
          >
            <Input size="middle" style={{ height: 36 }} autoComplete="username" />
          </Form.Item>

          <Form.Item
            label={<span className="text-[12px] font-medium text-[#4e5969]">密码</span>}
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
            style={{ marginBottom: 22 }}
          >
            <Input.Password size="middle" style={{ height: 36 }} autoComplete="current-password" />
          </Form.Item>

          <Form.Item style={{ marginBottom: 0 }}>
            <Button
              type="primary"
              htmlType="submit"
              block
              loading={loading}
              style={{ height: 36, fontSize: 13 }}
            >
              登录
            </Button>
          </Form.Item>
        </Form>
      </div>
    </div>
  )
}
