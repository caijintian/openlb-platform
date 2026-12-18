import React, { useEffect, useMemo, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  AuditOutlined,
  ClusterOutlined,
  DownOutlined,
  KeyOutlined,
  LineChartOutlined,
  LogoutOutlined,
  NodeIndexOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  SwapOutlined
} from '@ant-design/icons'
import { Dropdown, Input, Layout as AntLayout, Modal, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { ListenerRouteItem, UpstreamPoolItem } from '../types'
import {
  ProtocolTag,
  SoftTag,
  getPoolHealthStats,
  resolveDisplayEndpointHost
} from './skyline/CloudBadges'

const { Header, Sider, Content } = AntLayout

export const OpenLBMark: React.FC<{ size?: number }> = ({ size = 22 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
  >
    <rect x="2" y="2" width="20" height="20" rx="5" fill="#0064C8" />
    <path
      d="M7 12H11.5M11.5 12L16 7.5M11.5 12L16 16.5"
      stroke="#FFFFFF"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const AppGridIcon: React.FC = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <rect x="1.5" y="1.5" width="3.5" height="3.5" rx="0.7" />
    <rect x="6.25" y="1.5" width="3.5" height="3.5" rx="0.7" />
    <rect x="11" y="1.5" width="3.5" height="3.5" rx="0.7" />
    <rect x="1.5" y="6.25" width="3.5" height="3.5" rx="0.7" />
    <rect x="6.25" y="6.25" width="3.5" height="3.5" rx="0.7" />
    <rect x="11" y="6.25" width="3.5" height="3.5" rx="0.7" />
    <rect x="1.5" y="11" width="3.5" height="3.5" rx="0.7" />
    <rect x="6.25" y="11" width="3.5" height="3.5" rx="0.7" />
    <rect x="11" y="11" width="3.5" height="3.5" rx="0.7" />
  </svg>
)

interface NavItemDef {
  key: string
  label: string
  icon: React.ReactNode
  count?: number
  visible: boolean
}

interface NavGroupDef {
  title: string
  items: NavItemDef[]
}

export const Layout: React.FC = () => {
  const { user, logout, hasAnyPerm } = useAuth()
  const { allClusters } = useCluster()
  const [collapsed, setCollapsed] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchListeners, setSearchListeners] = useState<ListenerRouteItem[]>([])
  const [searchPools, setSearchPools] = useState<UpstreamPoolItem[]>([])
  const location = useLocation()
  const navigate = useNavigate()

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchTerm('')
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    if (!searchOpen) return
    Promise.all([
      api.get<ListenerRouteItem[]>('/routing/listeners').catch(() => ({ data: [] })),
      api.get<UpstreamPoolItem[]>('/routing/pools').catch(() => ({ data: [] }))
    ]).then(([lRes, pRes]) => {
      setSearchListeners(lRes.data || [])
      setSearchPools(pRes.data || [])
    })
  }, [searchOpen])

  const totalNodes = allClusters.reduce((acc, c) => acc + c.node_count, 0)
  const onlineNodes = allClusters.reduce((acc, c) => acc + c.online_node_count, 0)
  const offlineNodes = totalNodes - onlineNodes
  const totalListeners = allClusters.reduce((acc, c) => acc + c.listener_count, 0)
  const totalPools = allClusters.reduce((acc, c) => acc + c.pool_count, 0)

  const selectedKey = (() => {
    if (
      location.pathname === '/' ||
      location.pathname.startsWith('/monitor') ||
      location.pathname.startsWith('/overview')
    ) {
      return '/monitor'
    }
    if (location.pathname.startsWith('/load-balancers')) return '/load-balancers'
    if (location.pathname.startsWith('/listeners')) return '/listeners'
    if (location.pathname.startsWith('/pools')) return '/pools'
    if (location.pathname.startsWith('/certificates')) return '/certificates'
    if (location.pathname.startsWith('/credentials')) return '/credentials'
    if (location.pathname.startsWith('/audits')) return '/audits'
    if (location.pathname.startsWith('/system')) return '/system'
    return '/monitor'
  })()

  const navGroups: NavGroupDef[] = useMemo(
    () =>
      [
        {
          title: '观测与总览',
          items: [
            {
              key: '/monitor',
              label: '流量与端口监控',
              icon: <LineChartOutlined />,
              visible: hasAnyPerm('monitor:view', 'lb:view')
            }
          ]
        },
        {
          title: '实例与转发',
          items: [
            {
              key: '/load-balancers',
              label: '负载均衡实例',
              icon: <ClusterOutlined />,
              count: allClusters.length,
              visible: hasAnyPerm('lb:view')
            },
            {
              key: '/listeners',
              label: '监听管理',
              icon: <SwapOutlined />,
              count: totalListeners,
              visible: hasAnyPerm('listener:view', 'lb:view')
            },
            {
              key: '/pools',
              label: '后端服务器组',
              icon: <NodeIndexOutlined />,
              count: totalPools,
              visible: hasAnyPerm('pool:view', 'lb:view')
            }
          ]
        },
        {
          title: '安全与访问控制',
          items: [
            {
              key: '/certificates',
              label: 'SSL 证书管理',
              icon: <SafetyCertificateOutlined />,
              visible: hasAnyPerm('cert:view', 'cert:manage')
            },
            {
              key: '/credentials',
              label: 'SSH 凭据库',
              icon: <KeyOutlined />,
              visible: hasAnyPerm('cred:manage')
            },
            {
              key: '/audits',
              label: '操作审计日志',
              icon: <AuditOutlined />,
              visible: hasAnyPerm('audit:view')
            },
            {
              key: '/system',
              label: '账号与权限',
              icon: <SettingOutlined />,
              visible: hasAnyPerm('iam:manage', 'notify:manage')
            }
          ]
        }
      ]
        .map((g) => ({ ...g, items: g.items.filter((i) => i.visible) }))
        .filter((g) => g.items.length > 0),
    [hasAnyPerm, allClusters.length, totalListeners, totalPools]
  )

  const userMenu: MenuProps['items'] = [
    {
      key: 'role_info',
      disabled: true,
      label: <div className="text-[12px] text-[#5f6b7d]">当前角色：{user?.role_name || '未分配'}</div>
    },
    { type: 'divider' },
    {
      key: 'metrics',
      icon: <LineChartOutlined />,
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

  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )

  const searchResults = useMemo(() => {
    const kw = searchTerm.trim().toLowerCase()
    const matchedClusters = allClusters.filter((c) => {
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        (c.vip_address || '').toLowerCase().includes(kw) ||
        (c.environment || '').toLowerCase().includes(kw) ||
        (c.detected_engine_version || '').toLowerCase().includes(kw) ||
        c.engine.toLowerCase().includes(kw) ||
        c.nodes.some((n) => n.address.includes(kw) || n.name.toLowerCase().includes(kw))
      )
    })

    const matchedListeners = searchListeners
      .filter((lr) => {
        if (!kw) return false
        const cl = clusterMap[lr.cluster_id]
        const host = resolveDisplayEndpointHost(
          lr.bind_address,
          cl?.keepalived_enabled ? cl.vip_address : undefined,
          cl?.nodes[0]?.address
        )
        return (
          lr.name.toLowerCase().includes(kw) ||
          String(lr.bind_port).includes(kw) ||
          host.toLowerCase().includes(kw) ||
          (lr.domains || '').toLowerCase().includes(kw) ||
          lr.protocol.toLowerCase().includes(kw)
        )
      })
      .slice(0, 8)

    const matchedPools = searchPools
      .filter((p) => {
        if (!kw) return false
        return (
          p.name.toLowerCase().includes(kw) ||
          p.servers.some(
            (s) =>
              s.name.toLowerCase().includes(kw) ||
              `${s.address}:${s.port}`.toLowerCase().includes(kw)
          )
        )
      })
      .slice(0, 8)

    return { matchedClusters, matchedListeners, matchedPools }
  }, [allClusters, searchListeners, searchPools, searchTerm, clusterMap])

  return (
    <AntLayout className="min-h-screen bg-[#f2f3f5]">
      {/* Scheme A: Aliyun SLB 48px Pure-White Global Console Topbar */}
      <Header className="cloud-topbar">
        <div className="flex h-full items-center gap-3">
          <button
            type="button"
            className="cloud-app-grid"
            onClick={() => setCollapsed(!collapsed)}
            title={collapsed ? '展开左侧菜单' : '收起左侧菜单'}
          >
            <AppGridIcon />
          </button>

          <button
            type="button"
            onClick={() => navigate('/monitor')}
            className="flex cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left outline-none"
          >
            <OpenLBMark size={22} />
            <span className="text-[15px] font-bold tracking-tight text-[#1d2129]">OpenLB</span>
          </button>
        </div>

        <div className="flex h-full items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              setSearchTerm('')
              setSearchOpen(true)
            }}
            className="hidden h-[30px] w-[240px] cursor-pointer items-center justify-between gap-2 rounded-[4px] border border-[#e5e6eb] bg-[#f2f3f5] px-2.5 text-[12px] text-[#646a73] transition-colors hover:border-[#b3d4ff] hover:bg-white md:inline-flex"
          >
            <span className="inline-flex items-center gap-2 truncate">
              <SearchOutlined style={{ fontSize: 12 }} />
              <span>检索实例 / 端口 / 后端 IP</span>
            </span>
            <kbd className="mono-num rounded-[3px] border border-[#dce1e9] bg-white px-1.5 py-0.5 text-[10px] leading-none text-[#86909c]">
              Ctrl K
            </kbd>
          </button>

          <button
            type="button"
            onClick={() => navigate('/load-balancers')}
            className="hidden h-[28px] cursor-pointer items-center gap-1.5 rounded-[4px] border border-[#e5e6eb] bg-[#f2f3f5] px-2.5 text-[12px] text-[#1d2129] transition-colors hover:border-[#b3d4ff] sm:inline-flex"
          >
            <span
              className="inline-block h-[7px] w-[7px] rounded-full"
              style={{
                backgroundColor: offlineNodes > 0 ? '#f53f3f' : totalNodes > 0 ? '#00b42a' : '#86909c'
              }}
            />
            <span className="mono-num">
              {totalNodes > 0 ? `${onlineNodes}/${totalNodes} 节点在线` : '暂无计算节点'}
            </span>
          </button>

          <Dropdown menu={{ items: userMenu }} placement="bottomRight" trigger={['click']}>
            <div className="flex h-[30px] cursor-pointer items-center gap-2 rounded-[4px] border border-[#e5e6eb] bg-[#f2f3f5] px-2.5 transition-colors hover:border-[#b3d4ff] hover:bg-white">
              {user?.role_name && (
                <span className="hidden rounded-[3px] bg-[#e8f3ff] px-1.5 py-0.5 text-[11px] font-medium leading-none text-[#0064c8] sm:inline-block">
                  {user.role_name}
                </span>
              )}
              <span className="text-[12px] font-medium leading-none text-[#1d2129]">
                {user?.display_name || user?.username || 'admin'}
              </span>
              <DownOutlined style={{ fontSize: 10, color: '#646a73' }} />
            </div>
          </Dropdown>
        </div>
      </Header>

      <AntLayout className="bg-[#f2f3f5]">
        {/* Scheme A: Aliyun SLB Pure-White Grouped Product Sidebar */}
        <Sider
          width={210}
          collapsedWidth={56}
          collapsed={collapsed}
          theme="light"
          className="cloud-sider"
        >
          <div className="flex h-full flex-col py-2.5">
            <div className="flex-1 overflow-y-auto">
              {navGroups.map((group) => (
                <div key={group.title} className="mb-1.5">
                  {!collapsed && <div className="cloud-nav-group-title">{group.title}</div>}
                  {group.items.map((item) => {
                    const isActive = selectedKey === item.key
                    const btn = (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => navigate(item.key)}
                        className={`cloud-nav-item ${isActive ? 'active' : ''} ${
                          collapsed ? 'collapsed' : ''
                        }`}
                      >
                        <span className="inline-flex text-[14px]">{item.icon}</span>
                        {!collapsed && (
                          <>
                            <span className="truncate">{item.label}</span>
                            {item.count !== undefined && (
                              <span
                                className={`mono-num ml-auto text-[11px] ${
                                  isActive ? 'text-[#0064c8]' : 'text-[#86909c]'
                                }`}
                              >
                                {item.count}
                              </span>
                            )}
                          </>
                        )}
                      </button>
                    )
                    return collapsed ? (
                      <Tooltip key={item.key} title={item.label} placement="right">
                        {btn}
                      </Tooltip>
                    ) : (
                      btn
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
        </Sider>

        <Content
          style={{
            padding: '18px 22px 28px',
            minHeight: 'calc(100vh - 48px)',
            overflowX: 'hidden',
            backgroundColor: '#f2f3f5'
          }}
        >
          <Outlet />
        </Content>
      </AntLayout>

      {/* Global All-Resource Quick Jump Search Modal (Zero Placeholder Policy Compliant) */}
      <Modal
        title="全站快捷检索"
        width={580}
        open={searchOpen}
        onCancel={() => setSearchOpen(false)}
        footer={null}
      >
        <div className="space-y-3 pt-1">
          <div>
            <div className="mb-1.5 text-[12px] text-[#4e5969]">
              输入实例名、VIP、监听端口号、域名、服务器组或后端 IP
            </div>
            <Input
              autoFocus
              prefix={<SearchOutlined style={{ color: '#86909c' }} />}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              allowClear
            />
          </div>

          <div className="max-h-[380px] space-y-2.5 overflow-y-auto">
            {searchResults.matchedClusters.length === 0 &&
            searchResults.matchedListeners.length === 0 &&
            searchResults.matchedPools.length === 0 ? (
              <div className="rounded-[4px] border border-[#e5e6eb] py-10 text-center text-[12px] text-[#86909c]">
                未匹配到实例、监听器或后端服务器组
              </div>
            ) : (
              <>
                {searchResults.matchedClusters.length > 0 && (
                  <div className="overflow-hidden rounded-[4px] border border-[#e5e6eb]">
                    <div className="border-b border-[#eff1f5] bg-[#fafbfd] px-3 py-1.5 text-[11px] font-semibold text-[#647084]">
                      负载均衡实例 ({searchResults.matchedClusters.length})
                    </div>
                    <div className="divide-y divide-[#eff1f5]">
                      {searchResults.matchedClusters.map((cl) => (
                        <button
                          key={cl.id}
                          type="button"
                          onClick={() => {
                            setSearchOpen(false)
                            navigate(`/load-balancers/${cl.id}?tab=listeners`)
                          }}
                          className="flex w-full cursor-pointer items-center justify-between border-0 bg-white px-3.5 py-2.5 text-left transition-colors hover:bg-[#f7faff]"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-[#0064c8]">{cl.name}</span>
                              <SoftTag
                                tone={cl.engine === 'nginx' ? 'green' : 'blue'}
                                className="mono-num"
                              >
                                {cl.detected_engine_version ||
                                  (cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                              </SoftTag>
                            </div>
                            <div className="mono-num mt-0.5 text-[11px] text-[#86909c]">
                              VIP {cl.vip_address || '节点直连'} · {cl.listener_count} 监听 ·{' '}
                              {cl.pool_count} 服务器组
                            </div>
                          </div>
                          <span className="mono-num text-[11px] text-[#4e5969]">
                            {cl.online_node_count}/{cl.node_count} 在线
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {searchResults.matchedListeners.length > 0 && (
                  <div className="overflow-hidden rounded-[4px] border border-[#e5e6eb]">
                    <div className="border-b border-[#eff1f5] bg-[#fafbfd] px-3 py-1.5 text-[11px] font-semibold text-[#647084]">
                      监听端口 ({searchResults.matchedListeners.length})
                    </div>
                    <div className="divide-y divide-[#eff1f5]">
                      {searchResults.matchedListeners.map((lr) => {
                        const cl = clusterMap[lr.cluster_id]
                        const host = resolveDisplayEndpointHost(
                          lr.bind_address,
                          cl?.keepalived_enabled ? cl.vip_address : undefined,
                          cl?.nodes[0]?.address
                        )
                        return (
                          <button
                            key={lr.id}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false)
                              navigate(`/load-balancers/${lr.cluster_id}?tab=listeners`)
                            }}
                            className="flex w-full cursor-pointer items-center justify-between border-0 bg-white px-3.5 py-2 text-left transition-colors hover:bg-[#f7faff]"
                          >
                            <div className="flex items-center gap-2">
                              <ProtocolTag protocol={lr.protocol} />
                              <span className="mono-num font-bold text-[#1d2129]">
                                :{lr.bind_port}
                              </span>
                              <span className="font-medium text-[#1d2129]">{lr.name}</span>
                              <span className="mono-num text-[11px] text-[#86909c]">{host}</span>
                            </div>
                            <span className="text-[11px] text-[#0064c8]">{cl?.name || '-'}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {searchResults.matchedPools.length > 0 && (
                  <div className="overflow-hidden rounded-[4px] border border-[#e5e6eb]">
                    <div className="border-b border-[#eff1f5] bg-[#fafbfd] px-3 py-1.5 text-[11px] font-semibold text-[#647084]">
                      后端服务器组 ({searchResults.matchedPools.length})
                    </div>
                    <div className="divide-y divide-[#eff1f5]">
                      {searchResults.matchedPools.map((p) => {
                        const cl = clusterMap[p.cluster_id]
                        const h = getPoolHealthStats(p)
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false)
                              navigate(`/load-balancers/${p.cluster_id}?tab=pools`)
                            }}
                            className="flex w-full cursor-pointer items-center justify-between border-0 bg-white px-3.5 py-2 text-left transition-colors hover:bg-[#f7faff]"
                          >
                            <div className="flex items-center gap-2">
                              <ProtocolTag protocol={p.protocol} />
                              <span className="mono-num font-semibold text-[#1d2129]">{p.name}</span>
                              <span className="mono-num text-[11px] text-[#86909c]">
                                健康 {h.healthy}/{h.total}
                              </span>
                            </div>
                            <span className="text-[11px] text-[#0064c8]">{cl?.name || '-'}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </Modal>
    </AntLayout>
  )
}
