import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { api, TOKEN_KEY } from '../api/client'
import type { User } from '../types'

interface AuthContextValue {
  user: User | null
  loading: boolean
  permissions: string[]
  hasPerm: (code: string) => boolean
  hasAnyPerm: (...codes: string[]) => boolean
  canWrite: boolean
  isAdmin: boolean
  refreshMe: () => Promise<void>
  login: (username: string, password: string) => Promise<void>
  logout: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)

  const refreshMe = useCallback(async () => {
    const res = await api.get<User>('/auth/me')
    setUser(res.data)
  }, [])

  useEffect(() => {
    const tok = localStorage.getItem(TOKEN_KEY)
    if (!tok) {
      setLoading(false)
      return
    }
    refreshMe()
      .catch(() => {
        localStorage.removeItem(TOKEN_KEY)
        setUser(null)
      })
      .finally(() => setLoading(false))
  }, [refreshMe])

  const login = async (username: string, password: string) => {
    const res = await api.post<{ access_token: string; user: User }>('/auth/login', {
      username,
      password
    })
    localStorage.setItem(TOKEN_KEY, res.data.access_token)
    setUser(res.data.user)
  }

  const logout = () => {
    localStorage.removeItem(TOKEN_KEY)
    setUser(null)
  }

  const permSet = useMemo(() => new Set(user?.permissions || []), [user?.permissions])

  const hasPerm = useCallback(
    (code: string) => {
      if (!user) return false
      if (user.role === 'super_admin') return true
      return permSet.has(code)
    },
    [user, permSet]
  )

  const hasAnyPerm = useCallback(
    (...codes: string[]) => {
      if (!user) return false
      if (user.role === 'super_admin') return true
      return codes.some((c) => permSet.has(c))
    },
    [user, permSet]
  )

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        permissions: user?.permissions || [],
        hasPerm,
        hasAnyPerm,
        canWrite: hasAnyPerm(
          'lb:create',
          'node:manage',
          'listener:write',
          'pool:traffic',
          'pool:member',
          'pool:manage',
          'cert:manage',
          'cred:manage'
        ),
        isAdmin: hasPerm('iam:manage'),
        refreshMe,
        login,
        logout
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
