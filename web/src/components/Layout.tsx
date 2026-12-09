import React, { useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  ApartmentOutlined,
  AuditOutlined,
  ClusterOutlined,
  DashboardOutlined,
  DeploymentUnitOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  NodeIndexOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SwapOutlined,
  UserOutlined
} from '@ant-design/icons'
import { Avatar, Breadcrumb, Button, Dropdown, Layout as AntLayout, Menu, Select, Space, Tag } from 'antd'
import type { MenuProps } from 'antd'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'

const { Header, Sider, Content } = AntLayout

const ROUTE_META: Record<string, { group: string; title: string; needsCluster?: boolean }> = {
  '/': { group: '监控视图', title: '运行总览' },
  '/topology': { group: '监控视图', title: '流量拓扑', needsCluster: true },
  '/clusters': { group: '负载均衡', title: '实例与节点' },
  '/listeners': { group: '负载均衡', title: '监听与转发', needsCluster: true },
  '/pools': { group: '负载均衡', title: '后端服务器组', needsCluster: true },
  '/releases': { group: '负载均衡', title: '发布与回滚', needsCluster: true },
  '/certificates': { group: '安全治理', title: '证书管理' },
  '/governance': { group: '安全治理', title: '凭据与告警' },
  '/audits': { group: '安全治理', title: '操作审计' }
}

export const Layout: React.FC = () => {
  const { user, logout } = useAuth()
  const { clusters, activeClusterId, setActiveClusterId } = useCluster()
  const [collapsed, setCollapsed] = useState(false)
  const location = useLocation()
  const navigate = useNavigate()

  const meta = ROUTE_META[location.pathname] || { group: '控制台', title: '总览' }

  const menuItems: MenuProps['items'] = [
    {
      type: 'group',
      label: collapsed ? '' : '监控视图',
      children: [
        { key: '/', icon: <DashboardOutlined />, label: '运行总览' },
        { key: '/topology', icon: <ApartmentOutlined />, label: '流量拓扑' }
      ]
    },
    {
      type: 'group',
      label: collapsed ? '' : '负载均衡',
      children: [
        { key: '/clusters', icon: <ClusterOutlined />, label: '实例与节点' },
        { key: '/listeners', icon: <SwapOutlined />, label: '监听与转发' },
        { key: '/pools', icon: <NodeIndexOutlined />, label: '后端服务器组' },
        { key: '/releases', icon: <DeploymentUnitOutlined />, label: '发布与回滚' }
      ]
    },
    {
      type: 'group',
      label: collapsed ? '' : '安全治理',
      children: [
        { key: '/certificates', icon: <SafetyCertificateOutlined />, label: '证书管理' },
        { key: '/governance', icon: <SettingOutlined />, label: '凭据与告警' },
        { key: '/audits', icon: <AuditOutlined />, label: '操作审计' }
      ]
    }
  ]

  const userMenu: MenuProps['items'] = [
    {
      key: 'metrics',
      label: (
        <a href="/api/metrics/prometheus" target="_blank" rel="noreferrer">
          Prometheus 指标端点
        </a>
      )
    },
    { type: 'divider' },
    {
      key: 'logout',
      icon: <LogoutOutlined />,
      label: '退出登录',
      danger: true,
      onClick: () => {
        logout()
        navigate('/login')
      }
    }
  ]

  return (
    <AntLayout className="min-h-screen">
      <Sider
        width={216}
        collapsedWidth={56}
        collapsed={collapsed}
        theme="light"
        className="border-r border-[#e5e6eb]"
      >
        <div className="flex h-12 items-center gap-2.5 border-b border-[#e5e6eb] px-4">
          <div className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded bg-[#1677ff] text-xs font-bold text-white">
            OL
          </div>
          {!collapsed && (
            <span className="truncate text-[14px] font-semibold tracking-tight text-[#1d2129]">
              OpenLB 负载均衡
            </span>
          )}
        </div>

        <Menu
          mode="inline"
          selectedKeys={[location.pathname]}
          items={menuItems}
          onClick={({ key }) => navigate(key)}
          style={{ borderRight: 0, paddingTop: 6 }}
        />
      </Sider>

      <AntLayout>
        <Header
          style={{
            height: 48,
            lineHeight: '48px',
            padding: '0 20px',
            borderBottom: '1px solid #e5e6eb',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between'
          }}
        >
          <Space size={12}>
            <Button
              type="text"
              size="small"
              icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              onClick={() => setCollapsed(!collapsed)}
            />
            <Breadcrumb
              items={[
                { title: meta.group },
                { title: <span className="font-medium text-[#1d2129]">{meta.title}</span> }
              ]}
            />
          </Space>

          <Space size={16}>
            {clusters.length > 0 && (
              <Space size={6}>
                <span className="text-xs text-[#86909c]">当前实例</span>
                <Select
                  size="small"
                  style={{ width: 228 }}
                  value={activeClusterId ?? undefined}
                  onChange={(val) => setActiveClusterId(val)}
                  options={clusters.map((cl) => ({
                    value: cl.id,
                    label: (
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate">{cl.name}</span>
                        <Tag
                          color={cl.engine === 'haproxy' ? 'blue' : 'green'}
                          style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '16px' }}
                        >
                          {cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}
                        </Tag>
                      </div>
                    )
                  }))}
                />
              </Space>
            )}

            <Dropdown menu={{ items: userMenu }} placement="bottomRight">
              <div className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-[#f2f3f5]">
                <Avatar size={22} icon={<UserOutlined />} style={{ backgroundColor: '#1677ff' }} />
                <span className="text-xs font-medium text-[#1d2129]">
                  {user?.display_name || user?.username}
                </span>
              </div>
            </Dropdown>
          </Space>
        </Header>

        <Content style={{ padding: '16px 20px', overflowY: 'auto' }}>
          <Outlet />
        </Content>
      </AntLayout>
    </AntLayout>
  )
}
