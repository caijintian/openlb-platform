import React, { useEffect, useMemo, useState } from 'react'
import { KeyOutlined, PlusOutlined, SafetyOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Form,
  Input,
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
import { InlineDotStatus, SoftTag, type SoftTone } from '../components/skyline/CloudBadges'
import { SkylineTableToolbar } from '../components/skyline/SkylineTableToolbar'

function getRoleTone(code: string): SoftTone {
  if (code === 'super_admin') return 'blue'
  if (code === 'net_admin' || code === 'cert_sec') return 'purple'
  if (code === 'sre_ops' || code === 'traffic_duty') return 'green'
  return 'slate'
}
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { NotifyChannelItem, PermissionGroup, RoleItem, User } from '../types'

const CHANNEL_LABELS: Record<string, string> = {
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
  webhook: '通用 Webhook'
}

export const SystemPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { user: me, hasPerm, refreshMe } = useAuth()
  const { allClusters, groups } = useCluster()

  const canManageIAM = hasPerm('iam:manage')
  const canManageNotify = hasPerm('notify:manage')

  const [users, setUsers] = useState<User[]>([])
  const [roles, setRoles] = useState<RoleItem[]>([])
  const [permCatalog, setPermCatalog] = useState<PermissionGroup[]>([])
  const [channels, setChannels] = useState<NotifyChannelItem[]>([])
  const [loading, setLoading] = useState(false)

  // User Create/Edit Drawer
  const [userDrawerOpen, setUserDrawerOpen] = useState(false)
  const [editingUser, setEditingUser] = useState<User | null>(null)
  const [userForm] = Form.useForm()
  const [userSaving, setUserSaving] = useState(false)
  const watchRoleCode = Form.useWatch('role', userForm) || 'sre_ops'
  const watchScopeType = Form.useWatch('scope_type', userForm) || 'all'

  // Reset Password Modal
  const [pwdUser, setPwdUser] = useState<User | null>(null)
  const [pwdForm] = Form.useForm()
  const [pwdSaving, setPwdSaving] = useState(false)

  // Role Permission Matrix State
  const [selectedRoleId, setSelectedRoleId] = useState<number | null>(null)
  const [draftPerms, setDraftPerms] = useState<string[]>([])
  const [roleSaving, setRoleSaving] = useState(false)

  // Create Custom Role Modal
  const [newRoleOpen, setNewRoleOpen] = useState(false)
  const [newRoleForm] = Form.useForm()
  const [newRoleSaving, setNewRoleSaving] = useState(false)

  // Notify Channel Drawer
  const [chOpen, setChOpen] = useState(false)
  const [chForm] = Form.useForm()

  const loadAll = async () => {
    setLoading(true)
    try {
      const tasks: Promise<void>[] = []
      if (canManageIAM) {
        tasks.push(
          api.get<User[]>('/auth/users').then((r) => setUsers(r.data)),
          api.get<RoleItem[]>('/auth/roles').then((r) => {
            setRoles(r.data)
            setSelectedRoleId((prev) => {
              if (prev && r.data.some((x) => x.id === prev)) return prev
              return r.data[0]?.id ?? null
            })
          }),
          api.get<PermissionGroup[]>('/auth/permissions').then((r) => setPermCatalog(r.data))
        )
      }
      if (canManageNotify || canManageIAM) {
        tasks.push(
          api
            .get<NotifyChannelItem[]>('/governance/notifications')
            .then((r) => setChannels(r.data))
            .catch(() => {})
        )
      }
      await Promise.all(tasks)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAll()
  }, [canManageIAM, canManageNotify])

  const selectedRole = useMemo(
    () => roles.find((r) => r.id === selectedRoleId) || null,
    [roles, selectedRoleId]
  )

  useEffect(() => {
    if (selectedRole) {
      setDraftPerms(selectedRole.permissions)
    }
  }, [selectedRole?.id, selectedRole?.permissions.join(',')])

  const clusterNameMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [String(c.id), c.name])),
    [allClusters]
  )

  const roleMap = useMemo(() => Object.fromEntries(roles.map((r) => [r.code, r])), [roles])

  const selectedFormRole = roleMap[watchRoleCode]

  const formatScopeText = (u: User): string => {
    if (u.role === 'super_admin' || u.scope_type === 'all') return '全部实例'
    if (u.scope_type === 'groups') {
      return u.scope_values.length > 0 ? `分组：${u.scope_values.join('、')}` : '未指定分组'
    }
    if (u.scope_type === 'instances') {
      if (u.scope_values.length === 0) return '未指定实例'
      const names = u.scope_values.map((id) => clusterNameMap[String(id)] || `实例#${id}`)
      return `指定实例：${names.join('、')}`
    }
    return '全部实例'
  }

  const openCreateUser = () => {
    setEditingUser(null)
    userForm.resetFields()
    userForm.setFieldsValue({
      role: 'sre_ops',
      scope_type: 'all',
      scope_values: []
    })
    setUserDrawerOpen(true)
  }

  const openEditUser = (u: User) => {
    setEditingUser(u)
    userForm.resetFields()
    userForm.setFieldsValue({
      username: u.username,
      display_name: u.display_name,
      role: u.role,
      scope_type: u.role === 'super_admin' ? 'all' : u.scope_type || 'all',
      scope_values: u.scope_values || []
    })
    setUserDrawerOpen(true)
  }

  const handleSaveUser = async (values: any) => {
    setUserSaving(true)
    try {
      const payload: Record<string, any> = {
        display_name: values.display_name || '',
        role: values.role,
        scope_type: values.role === 'super_admin' ? 'all' : values.scope_type || 'all',
        scope_values:
          values.role === 'super_admin' || values.scope_type === 'all'
            ? []
            : (values.scope_values || []).map((v: any) => String(v))
      }
      if (editingUser) {
        await api.put(`/auth/users/${editingUser.id}`, payload)
        message.success(`账号 ${editingUser.username} 权限配置已更新`)
      } else {
        await api.post('/auth/users', {
          username: values.username,
          password: values.password,
          ...payload
        })
        message.success(`账号 ${values.username} 已创建`)
      }
      setUserDrawerOpen(false)
      await loadAll()
      if (editingUser && me && editingUser.id === me.id) {
        await refreshMe()
      }
    } finally {
      setUserSaving(false)
    }
  }

  const handleResetPassword = async () => {
    if (!pwdUser) return
    const values = await pwdForm.validateFields()
    setPwdSaving(true)
    try {
      await api.put(`/auth/users/${pwdUser.id}`, { password: values.password })
      message.success(`账号 ${pwdUser.username} 登录密码已重置`)
      setPwdUser(null)
      pwdForm.resetFields()
    } finally {
      setPwdSaving(false)
    }
  }

  const handleDeleteUser = async (u: User) => {
    await api.delete(`/auth/users/${u.id}`)
    message.success(`账号 ${u.username} 已删除`)
    await loadAll()
  }

  const handleTogglePerm = (code: string, checked: boolean) => {
    setDraftPerms((prev) =>
      checked ? Array.from(new Set([...prev, code])) : prev.filter((p) => p !== code)
    )
  }

  const handleToggleGroupPerms = (codes: string[], checked: boolean) => {
    setDraftPerms((prev) => {
      const next = new Set(prev)
      codes.forEach((c) => {
        if (checked) next.add(c)
        else next.delete(c)
      })
      return Array.from(next)
    })
  }

  const handleSaveRolePerms = async () => {
    if (!selectedRole) return
    setRoleSaving(true)
    try {
      await api.put(`/auth/roles/${selectedRole.id}`, { permissions: draftPerms })
      message.success(`角色「${selectedRole.name}」的权限配置已保存并即时生效`)
      await loadAll()
      await refreshMe()
    } finally {
      setRoleSaving(false)
    }
  }

  const handleCreateRole = async () => {
    const values = await newRoleForm.validateFields()
    setNewRoleSaving(true)
    try {
      const tpl = values.template_code ? roleMap[values.template_code] : null
      const res = await api.post<RoleItem>('/auth/roles', {
        name: values.name,
        description: values.description || '',
        permissions: tpl ? tpl.permissions : ['monitor:view', 'lb:view']
      })
      message.success(`自定义角色「${res.data.name}」已创建`)
      setNewRoleOpen(false)
      newRoleForm.resetFields()
      await loadAll()
      setSelectedRoleId(res.data.id)
    } finally {
      setNewRoleSaving(false)
    }
  }

  const handleDeleteRole = async (role: RoleItem) => {
    await api.delete(`/auth/roles/${role.id}`)
    message.success(`自定义角色「${role.name}」已删除`)
    await loadAll()
  }

  const onCreateChannel = async (values: any) => {
    await api.post('/governance/notifications', { ...values, enabled: true })
    message.success('告警通知渠道已添加')
    setChOpen(false)
    chForm.resetFields()
    await loadAll()
  }

  const tabItems = [
    ...(canManageIAM
      ? [
          {
            key: 'users',
            label: `平台账号与实例授权 (${users.length})`,
            children: (
              <div className="border border-[#e4e8f0]">
                <SkylineTableToolbar
                  leftActions={
                    <Button type="primary" icon={<PlusOutlined />} onClick={openCreateUser}>
                      新建账号
                    </Button>
                  }
                  onRefresh={loadAll}
                  refreshing={loading}
                />
                <Table<User>
                  rowKey="id"
                  loading={loading}
                  pagination={false}
                  dataSource={users}
                  columns={[
                    {
                      title: '登录账号',
                      dataIndex: 'username',
                      width: 140,
                      render: (v: string) => (
                        <span className="mono-num font-semibold text-[#181d28]">{v}</span>
                      )
                    },
                    {
                      title: '显示姓名',
                      dataIndex: 'display_name',
                      width: 140
                    },
                    {
                      title: '绑定角色',
                      width: 185,
                      render: (_, r) => (
                        <SoftTag tone={getRoleTone(r.role)}>{r.role_name || r.role}</SoftTag>
                      )
                    },
                    {
                      title: '管辖实例范围',
                      ellipsis: true,
                      render: (_, r) => (
                        <span className="text-[12px] text-[#4e5969]">{formatScopeText(r)}</span>
                      )
                    },
                    {
                      title: '状态',
                      dataIndex: 'is_active',
                      width: 96,
                      render: (v: boolean) => (
                        <InlineDotStatus active={v} activeText="正常" inactiveText="已禁用" />
                      )
                    },
                    {
                      title: '操作',
                      width: 245,
                      align: 'right',
                      render: (_, r) => (
                        <div className="whitespace-nowrap">
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={() => openEditUser(r)}
                          >
                            编辑权限
                          </Button>
                          <span className="ali-sep">|</span>
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={() => {
                              setPwdUser(r)
                              pwdForm.resetFields()
                            }}
                          >
                            重置密码
                          </Button>
                          {me?.id !== r.id && (
                            <>
                              <span className="ali-sep">|</span>
                              <Popconfirm
                                title={
                                  r.is_active
                                    ? `确认禁用账号 ${r.username}？`
                                    : `确认启用账号 ${r.username}？`
                                }
                                onConfirm={async () => {
                                  await api.put(`/auth/users/${r.id}`, { is_active: !r.is_active })
                                  message.success(
                                    r.is_active
                                      ? `已禁用账号 ${r.username}`
                                      : `已启用账号 ${r.username}`
                                  )
                                  await loadAll()
                                }}
                              >
                                <Button
                                  type="link"
                                  size="small"
                                  style={{ padding: 0, color: '#4e5969' }}
                                >
                                  {r.is_active ? '禁用' : '启用'}
                                </Button>
                              </Popconfirm>
                              <span className="ali-sep">|</span>
                              <Popconfirm
                                title={`确认永久删除账号 ${r.username}？`}
                                onConfirm={() => handleDeleteUser(r)}
                              >
                                <Button type="link" size="small" danger style={{ padding: 0 }}>
                                  删除
                                </Button>
                              </Popconfirm>
                            </>
                          )}
                        </div>
                      )
                    }
                  ]}
                />
              </div>
            )
          },
          {
            key: 'roles',
            label: `角色与细粒度权限矩阵 (${roles.length})`,
            children: (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                {/* Left Roles List */}
                <div className="border border-[#e4e8f0] bg-white lg:col-span-4">
                  <div className="flex items-center justify-between border-b border-[#e4e8f0] bg-[#f7f8fa] px-3.5 py-2.5">
                    <span className="text-[12px] font-semibold text-[#181d28]">
                      运维角色列表 ({roles.length})
                    </span>
                    <Button
                      type="primary"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        newRoleForm.resetFields()
                        setNewRoleOpen(true)
                      }}
                    >
                      新建自定义角色
                    </Button>
                  </div>
                  <div className="divide-y divide-[#eef1f6]">
                    {roles.map((r) => {
                      const active = r.id === selectedRoleId
                      return (
                        <div
                          key={r.id}
                          onClick={() => setSelectedRoleId(r.id)}
                          className={`cursor-pointer px-3.5 py-3 transition-colors ${
                            active
                              ? 'border-l-[3px] border-l-[#0064c8] bg-[#e8f3ff]/60'
                              : 'border-l-[3px] border-l-transparent hover:bg-[#f7f8fa]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13px] font-semibold text-[#181d28]">
                              {r.name}
                            </span>
                            <SoftTag tone={r.is_builtin ? 'slate' : 'blue'}>
                              {r.is_builtin ? '内置' : '自定义'}
                            </SoftTag>
                          </div>
                          <div className="mt-1 line-clamp-2 text-[11px] leading-[1.5] text-[#647084]">
                            {r.description || '自定义权限组合角色'}
                          </div>
                          <div className="mono-num mt-1.5 flex items-center justify-between text-[11px] text-[#7b8698]">
                            <span>已授 {r.permissions.length} 项权限</span>
                            <span>{r.user_count} 个账号</span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                {/* Right Permission Matrix */}
                <div className="border border-[#e4e8f0] bg-white lg:col-span-8">
                  {!selectedRole ? (
                    <div className="py-16">
                      <Empty description="请在左侧选择一个角色查看权限矩阵" />
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e8f0] bg-[#f7f8fa] px-4 py-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <SafetyOutlined className="text-[#0064c8]" />
                            <span className="text-[14px] font-semibold text-[#181d28]">
                              {selectedRole.name}
                            </span>
                            <SoftTag tone="blue" className="mono-num">
                              已勾选 {draftPerms.length} / 18 项权限
                            </SoftTag>
                          </div>
                          <div className="mt-1 text-[12px] text-[#5f6b7d]">
                            {selectedRole.description || '可按业务需要自由勾选功能操作权限，保存后即时对关联账号生效'}
                          </div>
                        </div>

                        <Space size={8}>
                          {!selectedRole.is_builtin && (
                            <Popconfirm
                              title={`确认删除自定义角色「${selectedRole.name}」？`}
                              onConfirm={() => handleDeleteRole(selectedRole)}
                            >
                              <Button danger size="small">
                                删除角色
                              </Button>
                            </Popconfirm>
                          )}
                          <Button
                            type="primary"
                            size="small"
                            disabled={selectedRole.code === 'super_admin'}
                            loading={roleSaving}
                            onClick={handleSaveRolePerms}
                          >
                            {selectedRole.code === 'super_admin'
                              ? '超管固定全权'
                              : '保存角色权限'}
                          </Button>
                        </Space>
                      </div>

                      <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2">
                        {permCatalog.map((grp) => {
                          const groupCodes = grp.items.map((it) => it.code)
                          const checkedCount = groupCodes.filter((c) =>
                            draftPerms.includes(c)
                          ).length
                          const allChecked = checkedCount === groupCodes.length
                          const indeterminate = checkedCount > 0 && !allChecked
                          const locked = selectedRole.code === 'super_admin'
                          return (
                            <div
                              key={grp.group}
                              className="rounded-[4px] border border-[#e4e8f0] bg-white"
                            >
                              <div className="flex items-center justify-between border-b border-[#eef1f6] bg-[#fafbfd] px-3 py-2">
                                <Checkbox
                                  checked={allChecked}
                                  indeterminate={indeterminate}
                                  disabled={locked}
                                  onChange={(e) =>
                                    handleToggleGroupPerms(groupCodes, e.target.checked)
                                  }
                                >
                                  <span className="text-[12px] font-semibold text-[#181d28]">
                                    {grp.group}
                                  </span>
                                </Checkbox>
                                <span className="mono-num text-[11px] text-[#7b8698]">
                                  {checkedCount}/{groupCodes.length}
                                </span>
                              </div>
                              <div className="space-y-2 p-3">
                                {grp.items.map((item) => (
                                  <div key={item.code} className="flex items-start justify-between gap-2">
                                    <Checkbox
                                      checked={draftPerms.includes(item.code)}
                                      disabled={locked}
                                      onChange={(e) =>
                                        handleTogglePerm(item.code, e.target.checked)
                                      }
                                    >
                                      <span className="text-[12px] text-[#2c3545]">
                                        {item.label}
                                      </span>
                                    </Checkbox>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )
          }
        ]
      : []),
    ...(canManageNotify
      ? [
          {
            key: 'notify',
            label: `告警通知渠道 (${channels.length})`,
            children: (
              <div className="border border-[#e4e8f0]">
                <SkylineTableToolbar
                  leftActions={
                    <Button
                      type="primary"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        chForm.resetFields()
                        chForm.setFieldsValue({ channel_type: 'wecom' })
                        setChOpen(true)
                      }}
                    >
                      新建通知渠道
                    </Button>
                  }
                  onRefresh={loadAll}
                  refreshing={loading}
                />
                <Table<NotifyChannelItem>
                  rowKey="id"
                  loading={loading}
                  pagination={false}
                  dataSource={channels}
                  columns={[
                    {
                      title: '渠道名称',
                      dataIndex: 'name',
                      render: (v: string) => <span className="font-medium text-[#181d28]">{v}</span>
                    },
                    {
                      title: '渠道类型',
                      dataIndex: 'channel_type',
                      width: 130,
                      render: (v: string) => (
                        <SoftTag tone="blue">{CHANNEL_LABELS[v] || v}</SoftTag>
                      )
                    },
                    {
                      title: '脱敏 Webhook 地址',
                      dataIndex: 'masked_url',
                      render: (v: string) => <span className="mono-num text-[12px]">{v}</span>
                    },
                    {
                      title: '状态',
                      width: 100,
                      render: (_, r) => <InlineDotStatus active={r.enabled} />
                    },
                    {
                      title: '操作',
                      width: 150,
                      align: 'right',
                      render: (_, r) => (
                        <Space size={12}>
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={async () => {
                              await api.post(`/governance/notifications/${r.id}/test`)
                              message.success('测试告警已发送')
                            }}
                          >
                            发送测试
                          </Button>
                          <Popconfirm
                            title="确认删除此告警渠道？"
                            onConfirm={async () => {
                              await api.delete(`/governance/notifications/${r.id}`)
                              message.success('渠道已删除')
                              await loadAll()
                            }}
                          >
                            <Button type="link" size="small" danger style={{ padding: 0 }}>
                              删除
                            </Button>
                          </Popconfirm>
                        </Space>
                      )
                    }
                  ]}
                />
              </div>
            )
          }
        ]
      : [])
  ]

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between">
        <h1 className="m-0 text-[17px] font-semibold text-[#1d2129]">账号与权限</h1>
      </div>

      <div className="sky-panel">
        <Tabs className="skyline-detail-tabs" items={tabItems} />
      </div>

      {/* Create / Edit User Drawer (Clean Bottom Footer + Pure Chinese Role Names + Resource Scope) */}
      <Drawer
        title={editingUser ? `编辑账号权限：${editingUser.username}` : '新建平台账号'}
        width={480}
        open={userDrawerOpen}
        onClose={() => setUserDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setUserDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={userSaving} onClick={() => userForm.submit()}>
              {editingUser ? '保存修改' : '确认创建'}
            </Button>
          </Space>
        }
      >
        <Form form={userForm} layout="vertical" onFinish={handleSaveUser}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="登录账号"
              name="username"
              rules={[{ required: true, message: '请填写登录账号' }]}
            >
              <Input className="mono-num" disabled={editingUser !== null} />
            </Form.Item>
            <Form.Item label="显示姓名" name="display_name">
              <Input />
            </Form.Item>
          </div>

          {!editingUser && (
            <Form.Item
              label="初始密码"
              name="password"
              rules={[
                { required: true, message: '请设置初始密码' },
                { min: 6, message: '密码长度不少于 6 位' }
              ]}
            >
              <Input.Password />
            </Form.Item>
          )}

          <Form.Item
            label="绑定运维角色"
            name="role"
            rules={[{ required: true, message: '请选择角色' }]}
          >
            <Select
              options={roles.map((r) => ({
                value: r.code,
                label: r.name
              }))}
            />
          </Form.Item>

          {selectedFormRole && (
            <div className="mb-4 rounded-[4px] border border-[#e4e8f0] bg-[#f8fafc] px-3 py-2 text-[12px] text-[#4e5969]">
              <div className="font-medium text-[#181d28]">
                当前角色拥有 {selectedFormRole.permissions.length} 项细粒度权限
              </div>
              <div className="mt-0.5 text-[11px] text-[#647084]">
                {selectedFormRole.description || '自定义角色权限组'}
              </div>
            </div>
          )}

          {watchRoleCode === 'super_admin' ? (
            <div className="rounded-[4px] border border-[#dce8ff] bg-[#f4f8ff] px-3 py-2.5 text-[12px] text-[#2b528c]">
              超级管理员默认管辖平台内全部负载均衡实例，无需单独划分资源范围。
            </div>
          ) : (
            <div className="rounded-[4px] border border-[#e4e8f0] bg-[#fafbfd] p-3.5">
              <Form.Item label="管辖实例范围" name="scope_type" style={{ marginBottom: 12 }}>
                <Radio.Group
                  optionType="button"
                  buttonStyle="solid"
                  size="small"
                  onChange={() => userForm.setFieldValue('scope_values', [])}
                  options={[
                    { value: 'all', label: '全部实例' },
                    { value: 'groups', label: '按自定义分组' },
                    { value: 'instances', label: '按指定实例' }
                  ]}
                />
              </Form.Item>

              {watchScopeType === 'groups' && (
                <Form.Item
                  label="勾选允许操作的实例分组"
                  name="scope_values"
                  style={{ marginBottom: 0 }}
                >
                  {groups.length > 0 ? (
                    <Checkbox.Group
                      className="grid grid-cols-2 gap-2"
                      options={groups.map((g) => ({ label: g, value: g }))}
                    />
                  ) : (
                    <div className="text-[12px] text-[#7b8698]">
                      当前暂无自定义分组，请先在负载均衡实例中配置分组名称或改用「按指定实例」授权。
                    </div>
                  )}
                </Form.Item>
              )}

              {watchScopeType === 'instances' && (
                <Form.Item
                  label="勾选允许访问与操作的负载均衡实例"
                  name="scope_values"
                  style={{ marginBottom: 0 }}
                >
                  {allClusters.length > 0 ? (
                    <Checkbox.Group
                      className="flex flex-col gap-2"
                      options={allClusters.map((c) => ({
                        value: String(c.id),
                        label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}${
                          c.vip_address ? ` · ${c.vip_address}` : ''
                        })`
                      }))}
                    />
                  ) : (
                    <div className="text-[12px] text-[#7b8698]">当前平台暂无负载均衡实例</div>
                  )}
                </Form.Item>
              )}
            </div>
          )}
        </Form>
      </Drawer>

      {/* Reset Password Modal */}
      <Modal
        title={
          <Space size={6}>
            <KeyOutlined className="text-[#0064c8]" />
            <span>重置登录密码：{pwdUser?.username}</span>
          </Space>
        }
        width={400}
        open={pwdUser !== null}
        onCancel={() => setPwdUser(null)}
        onOk={handleResetPassword}
        confirmLoading={pwdSaving}
        okText="确认重置"
        cancelText="取消"
      >
        <Form form={pwdForm} layout="vertical" style={{ paddingTop: 8 }}>
          <Form.Item
            label="新密码"
            name="password"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 6, message: '密码长度不少于 6 位' }
            ]}
          >
            <Input.Password />
          </Form.Item>
        </Form>
      </Modal>

      {/* Create Custom Role Modal */}
      <Modal
        title="新建自定义角色"
        width={460}
        open={newRoleOpen}
        onCancel={() => setNewRoleOpen(false)}
        onOk={handleCreateRole}
        confirmLoading={newRoleSaving}
        okText="创建并配置权限"
        cancelText="取消"
      >
        <Form form={newRoleForm} layout="vertical" style={{ paddingTop: 8 }}>
          <Form.Item
            label="角色名称"
            name="name"
            rules={[{ required: true, message: '请填写角色名称' }]}
          >
            <Input />
          </Form.Item>
          <Form.Item label="角色职责说明" name="description">
            <Input />
          </Form.Item>
          <Form.Item label="初始权限模板（选填，创建后可在右侧自由增减）" name="template_code">
            <Select
              allowClear
              options={roles.map((r) => ({ value: r.code, label: r.name }))}
            />
          </Form.Item>
        </Form>
      </Modal>

      {/* Notification Channel Drawer */}
      <Drawer
        title="新建告警通知渠道"
        width={440}
        open={chOpen}
        onClose={() => setChOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setChOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => chForm.submit()}>
              保存渠道
            </Button>
          </Space>
        }
      >
        <Form form={chForm} layout="vertical" onFinish={onCreateChannel}>
          <Form.Item label="渠道名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="渠道类型" name="channel_type" rules={[{ required: true }]}>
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
            <Input className="mono-num" />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
