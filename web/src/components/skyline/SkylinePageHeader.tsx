import React from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { Breadcrumb } from 'antd'

export interface BreadcrumbNode {
  title: string
  to?: string
}

interface SkylinePageHeaderProps {
  breadcrumbs: BreadcrumbNode[]
  title: React.ReactNode
  backTo?: string
  extra?: React.ReactNode
}

export const SkylinePageHeader: React.FC<SkylinePageHeaderProps> = ({
  breadcrumbs,
  title,
  backTo,
  extra
}) => {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
      <div>
        <Breadcrumb
          style={{ fontSize: 12, marginBottom: 4 }}
          items={breadcrumbs.map((b, idx) => ({
            title: b.to ? (
              <Link to={b.to} className="text-[#5c6470] hover:text-[#0068ff]">
                {b.title}
              </Link>
            ) : (
              <span className={idx === breadcrumbs.length - 1 ? 'text-[#1f2329]' : 'text-[#5c6470]'}>
                {b.title}
              </span>
            )
          }))}
        />
        <div className="flex items-center gap-2.5">
          {backTo && (
            <Link
              to={backTo}
              className="flex h-6 w-6 items-center justify-center rounded-[2px] border border-[#d4d9e2] bg-white text-[#5c6470] hover:border-[#0068ff] hover:text-[#0068ff]"
              title="返回列表"
            >
              <ArrowLeftOutlined style={{ fontSize: 11 }} />
            </Link>
          )}
          <div className="text-[16px] font-semibold leading-6 text-[#1f2329]">{title}</div>
        </div>
      </div>
      {extra && <div className="flex items-center gap-2">{extra}</div>}
    </div>
  )
}
