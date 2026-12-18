import React from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { Spin } from 'antd'
import { Layout } from './components/Layout'
import { AuthProvider, useAuth } from './context/AuthContext'
import { ClusterProvider } from './context/ClusterContext'
import { AuditLogsPage } from './pages/AuditLogsPage'
import { CertificatesPage } from './pages/CertificatesPage'
import { CredentialsPage } from './pages/CredentialsPage'
import { ListenersPage } from './pages/ListenersPage'
import { LoadBalancerDetailPage } from './pages/LoadBalancerDetailPage'
import { LoadBalancersPage } from './pages/LoadBalancersPage'
import { LoginPage } from './pages/LoginPage'
import { PoolsPage } from './pages/PoolsPage'
import { PortMonitorPage } from './pages/PortMonitorPage'
import { SystemPage } from './pages/SystemPage'

const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, loading } = useAuth()
  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#f0f2f5]">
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
            <Route index element={<Navigate to="/monitor" replace />} />
            <Route path="monitor" element={<PortMonitorPage />} />
            <Route path="overview" element={<Navigate to="/monitor" replace />} />
            <Route path="load-balancers" element={<LoadBalancersPage />} />
            <Route path="load-balancers/:id" element={<LoadBalancerDetailPage />} />
            <Route path="listeners" element={<ListenersPage />} />
            <Route path="pools" element={<PoolsPage />} />
            <Route path="certificates" element={<CertificatesPage />} />
            <Route path="credentials" element={<CredentialsPage />} />
            <Route path="system" element={<SystemPage />} />
            <Route path="audits" element={<AuditLogsPage />} />

            {/* Legacy route redirects */}
            <Route path="clusters" element={<Navigate to="/load-balancers" replace />} />
            <Route path="topology" element={<Navigate to="/load-balancers" replace />} />
            <Route path="releases" element={<Navigate to="/load-balancers" replace />} />
            <Route path="governance" element={<Navigate to="/credentials" replace />} />
          </Route>
          <Route path="*" element={<Navigate to="/monitor" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}

export default App
