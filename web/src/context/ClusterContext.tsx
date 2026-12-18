import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import type { LBClusterItem } from '../types'
import { useAuth } from './AuthContext'

interface ClusterContextValue {
  allClusters: LBClusterItem[]
  clusters: LBClusterItem[]
  groups: string[]
  groupFilter: string
  setGroupFilter: (group: string) => void
  loading: boolean
  refreshClusters: () => Promise<void>
}

const ClusterContext = createContext<ClusterContextValue | null>(null)

export const ClusterProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth()
  const [allClusters, setAllClusters] = useState<LBClusterItem[]>([])
  const [groupFilter, setGroupFilter] = useState<string>('all')
  const [loading, setLoading] = useState(false)

  const refreshClusters = useCallback(async () => {
    if (!user) return
    setLoading(true)
    try {
      const res = await api.get<LBClusterItem[]>('/clusters')
      setAllClusters(res.data)
    } finally {
      setLoading(false)
    }
  }, [user])

  useEffect(() => {
    refreshClusters()
  }, [refreshClusters])

  const groups = useMemo(() => {
    const set = new Set<string>()
    for (const c of allClusters) {
      const g = (c.environment || '').trim()
      if (g) set.add(g)
    }
    return Array.from(set)
  }, [allClusters])

  const clusters = useMemo(() => {
    if (groupFilter === 'all') return allClusters
    return allClusters.filter((c) => (c.environment || '').trim() === groupFilter)
  }, [allClusters, groupFilter])

  return (
    <ClusterContext.Provider
      value={{
        allClusters,
        clusters,
        groups,
        groupFilter,
        setGroupFilter,
        loading,
        refreshClusters
      }}
    >
      {children}
    </ClusterContext.Provider>
  )
}

export function useCluster(): ClusterContextValue {
  const ctx = useContext(ClusterContext)
  if (!ctx) throw new Error('useCluster must be used within ClusterProvider')
  return ctx
}
