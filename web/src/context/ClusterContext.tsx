import React, { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { api } from '../api/client'
import type { LBClusterItem } from '../types'
import { useAuth } from './AuthContext'

interface ClusterContextValue {
  clusters: LBClusterItem[]
  activeClusterId: number | null
  activeCluster: LBClusterItem | null
  setActiveClusterId: (id: number) => void
  refreshClusters: () => Promise<void>
}

const ClusterContext = createContext<ClusterContextValue | null>(null)

export const ClusterProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth()
  const [clusters, setClusters] = useState<LBClusterItem[]>([])
  const [activeClusterId, setActiveClusterId] = useState<number | null>(null)

  const refreshClusters = useCallback(async () => {
    if (!user) return
    const res = await api.get<LBClusterItem[]>('/clusters')
    setClusters(res.data)
    setActiveClusterId((prev) => {
      if (prev && res.data.some((c) => c.id === prev)) return prev
      return res.data[0]?.id ?? null
    })
  }, [user])

  useEffect(() => {
    refreshClusters()
  }, [refreshClusters])

  const activeCluster = clusters.find((c) => c.id === activeClusterId) || null

  return (
    <ClusterContext.Provider
      value={{
        clusters,
        activeClusterId,
        activeCluster,
        setActiveClusterId,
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
