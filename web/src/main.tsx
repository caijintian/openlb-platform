import React from 'react'
import ReactDOM from 'react-dom/client'
import { App as AntdApp, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: '#0064c8',
          colorPrimaryHover: '#0052a6',
          colorInfo: '#0064c8',
          colorSuccess: '#00b42a',
          colorWarning: '#ff7d00',
          colorError: '#f53f3f',
          colorLink: '#0064c8',
          colorLinkHover: '#0052a6',
          colorText: '#1d2129',
          colorTextSecondary: '#4e5969',
          colorBgLayout: '#f2f3f5',
          colorBorder: '#d9dfe8',
          colorBorderSecondary: '#e5e6eb',
          borderRadius: 4,
          borderRadiusLG: 4,
          borderRadiusSM: 3,
          fontSize: 12,
          controlHeight: 30,
          boxShadow: '0 2px 8px rgba(15, 23, 42, 0.06)'
        },
        components: {
          Layout: {
            headerBg: '#ffffff',
            siderBg: '#ffffff',
            bodyBg: '#f2f3f5',
            headerHeight: 48
          },
          Button: {
            borderRadius: 4,
            controlHeight: 30,
            controlHeightSM: 26,
            primaryShadow: 'none',
            defaultShadow: 'none',
            dangerShadow: 'none'
          },
          Input: {
            borderRadius: 4,
            controlHeight: 30
          },
          Select: {
            borderRadius: 4,
            controlHeight: 30
          },
          Table: {
            borderRadius: 4,
            headerBg: '#f7f8fa',
            headerColor: '#525d6f',
            rowHoverBg: '#f7faff'
          },
          Tabs: {
            itemSelectedColor: '#0064c8',
            inkBarColor: '#0064c8',
            horizontalItemPadding: '11px 0',
            horizontalItemGutter: 26
          }
        }
      }}
    >
      <AntdApp>
        <App />
      </AntdApp>
    </ConfigProvider>
  </React.StrictMode>
)
