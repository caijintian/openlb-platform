import React from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { Spin } from 'antd'
import { Layout } from './components/Layout'
import { AuthProvider, useAuth } from './context/AuthContext'
import { ClusterProvider } from './context/ClusterContext'
import { AuditLogsPage } from './pages/AuditLogsPage'
import { CertificatesPage } from './pages/CertificatesPage'
import { ClustersPage } from './pages/ClustersPage'
import { DashboardPage } from './pages/DashboardPage'
import { GovernancePage } from './pages/GovernancePage'
import { ListenersPage } from './pages/ListenersPage'
import { LoginPage } from './pages/LoginPage'
import { PoolsPage } from './pages/PoolsPage'
import { ReleasesPage } from './pages/ReleasesPage'
import { TopologyPage } from './pages/TopologyPage'

const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, loading } = useAuth()
  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f2f3f5]">
        <Spin />
      </div>
    )
  }
  if (!user) return <Navigate to="/login" replace />
  return <ClusterProvider>{children}</ClusterProvider>
}

export const App: React.FC = () => {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <Layout />
              </ProtectedRoute>
            }
          >
            <Route index element={<DashboardPage />} />
            <Route path="topology" element={<TopologyPage />} />
            <Route path="clusters" element={<ClustersPage />} />
            <Route path="listeners" element={<ListenersPage />} />
            <Route path="pools" element={<PoolsPage />} />
            <Route path="releases" element={<ReleasesPage />} />
            <Route path="certificates" element={<CertificatesPage />} />
            <Route path="governance" element={<GovernancePage />} />
            <Route path="audits" element={<AuditLogsPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}

export default App
