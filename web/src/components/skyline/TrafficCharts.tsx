import React, { useState } from 'react'

export const SparklineSvg: React.FC<{
  values: number[]
  color?: string
  width?: number
  height?: number
}> = ({ values, color = '#0064c8', width = 76, height = 22 }) => {
  const arr = values.length >= 2 ? values : [0, 0]
  const max = Math.max(...arr, 1)
  const min = Math.min(...arr, 0)
  const pts = arr
    .map((v, idx) => {
      const x = (idx / (arr.length - 1)) * (width - 4) + 2
      const y = height - 3 - ((v - min) / (max - min || 1)) * (height - 6)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="inline-block align-middle"
    >
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.7"
        points={pts}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export const DualAreaBandwidthChart: React.FC<{
  labels: string[]
  inSeries: number[]
  outSeries: number[]
}> = ({ labels, inSeries, outSeries }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const W = 560
  const H = 190
  const padL = 44
  const padR = 14
  const padT = 16
  const padB = 26
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const count = Math.max(inSeries.length, outSeries.length, 2)
  const safeIn = inSeries.length >= 2 ? inSeries : [0, 0]
  const safeOut = outSeries.length >= 2 ? outSeries : [0, 0]
  const safeLabels = labels.length === count ? labels : Array.from({ length: count }, () => '')

  const rawMax = Math.max(...safeOut, ...safeIn, 1)
  const maxVal = rawMax <= 5 ? Math.ceil(rawMax * 1.2 * 10) / 10 : Math.ceil(rawMax * 1.15)

  const toXY = (arr: number[]) =>
    arr.map((v, i) => ({
      x: padL + (i / Math.max(arr.length - 1, 1)) * plotW,
      y: padT + plotH - (v / maxVal) * plotH
    }))

  const outPts = toXY(safeOut)
  const inPts = toXY(safeIn)

  const linePath = (pts: { x: number; y: number }[]) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  const areaPath = (pts: { x: number; y: number }[]) =>
    `${linePath(pts)} L ${pts[pts.length - 1].x.toFixed(1)} ${padT + plotH} L ${pts[0].x.toFixed(1)} ${padT + plotH} Z`

  const gridLines = [0, 1, 2, 3].map((g) => {
    const y = padT + (g / 3) * plotH
    const val = maxVal * (1 - g / 3)
    const label = maxVal <= 5 ? val.toFixed(1) : String(Math.round(val))
    return { y, label }
  })

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block h-[190px] w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id="openlbGradOut" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0064c8" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#0064c8" stopOpacity="0.01" />
          </linearGradient>
          <linearGradient id="openlbGradIn" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#00b42a" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#00b42a" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {gridLines.map((g, i) => (
          <g key={i}>
            <line x1={padL} y1={g.y} x2={W - padR} y2={g.y} stroke="#edf0f5" strokeWidth="1" />
            <text
              x={padL - 6}
              y={g.y + 4}
              textAnchor="end"
              fontSize="10"
              fill="#7b8698"
              fontFamily="Consolas, monospace"
            >
              {g.label}
            </text>
          </g>
        ))}

        <path d={areaPath(outPts)} fill="url(#openlbGradOut)" />
        <path d={linePath(outPts)} fill="none" stroke="#0064c8" strokeWidth="2" />
        <path d={areaPath(inPts)} fill="url(#openlbGradIn)" />
        <path
          d={linePath(inPts)}
          fill="none"
          stroke="#00b42a"
          strokeWidth="1.8"
          strokeDasharray="4 2"
        />

        {safeLabels.map((lb, idx) => {
          if (idx % 2 !== 0 && idx !== safeLabels.length - 1) return null
          const lx = padL + (idx / Math.max(safeLabels.length - 1, 1)) * plotW
          return (
            <text
              key={idx}
              x={lx}
              y={H - 7}
              textAnchor="middle"
              fontSize="10"
              fill="#7b8698"
              fontFamily="Consolas, monospace"
            >
              {lb}
            </text>
          )
        })}

        {hoverIdx !== null && outPts[hoverIdx] && inPts[hoverIdx] && (
          <g>
            <line
              x1={outPts[hoverIdx].x}
              y1={padT}
              x2={outPts[hoverIdx].x}
              y2={padT + plotH}
              stroke="#cbd5e1"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
            <circle cx={outPts[hoverIdx].x} cy={outPts[hoverIdx].y} r="3.5" fill="#0064c8" stroke="#fff" strokeWidth="1.5" />
            <circle cx={inPts[hoverIdx].x} cy={inPts[hoverIdx].y} r="3.5" fill="#00b42a" stroke="#fff" strokeWidth="1.5" />
          </g>
        )}

        {outPts.map((pt, idx) => {
          const sliceW = plotW / Math.max(outPts.length - 1, 1)
          return (
            <rect
              key={idx}
              x={Math.max(padL, pt.x - sliceW / 2)}
              y={padT}
              width={sliceW}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(idx)}
            />
          )
        })}
      </svg>

      {hoverIdx !== null && (
        <div className="pointer-events-none absolute right-3 top-2 rounded-[3px] border border-[#dce2ec] bg-white/95 px-2.5 py-1.5 text-[11px] shadow-sm">
          <div className="mono-num font-medium text-[#1d2129]">{safeLabels[hoverIdx] || '-'}</div>
          <div className="mono-num text-[#0064c8]">出站: {safeOut[hoverIdx]} Mbps</div>
          <div className="mono-num text-[#009a29]">入站: {safeIn[hoverIdx]} Mbps</div>
        </div>
      )}
    </div>
  )
}

export const QpsAreaChart: React.FC<{
  labels: string[]
  series: number[]
  color?: string
  metricLabel?: string
  unit?: string
}> = ({ labels, series, color = '#6b21a8', metricLabel = '请求速率', unit = ' QPS' }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const W = 560
  const H = 190
  const padL = 44
  const padR = 14
  const padT = 16
  const padB = 26
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const safeArr = series.length >= 2 ? series : [0, 0]
  const safeLabels = labels.length === safeArr.length ? labels : Array.from({ length: safeArr.length }, () => '')
  const rawMax = Math.max(...safeArr, 1)
  const maxVal = rawMax <= 5 ? Math.max(4, Math.ceil(rawMax * 1.4)) : Math.ceil(rawMax * 1.2)
  const gradId = `openlbGrad_${color.replace('#', '')}`

  const pts = safeArr.map((v, i) => ({
    x: padL + (i / Math.max(safeArr.length - 1, 1)) * plotW,
    y: padT + plotH - (v / maxVal) * plotH
  }))
  const lineStr = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  const areaStr = `${lineStr} L ${pts[pts.length - 1].x.toFixed(1)} ${padT + plotH} L ${pts[0].x.toFixed(1)} ${padT + plotH} Z`

  const gridLines = [0, 1, 2, 3].map((g) => ({
    y: padT + (g / 3) * plotH,
    label: String(Math.round(maxVal * (1 - g / 3)))
  }))

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block h-[190px] w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.22" />
            <stop offset="100%" stopColor={color} stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {gridLines.map((g, i) => (
          <g key={i}>
            <line x1={padL} y1={g.y} x2={W - padR} y2={g.y} stroke="#edf0f5" strokeWidth="1" />
            <text
              x={padL - 6}
              y={g.y + 4}
              textAnchor="end"
              fontSize="10"
              fill="#7b8698"
              fontFamily="Consolas, monospace"
            >
              {g.label}
            </text>
          </g>
        ))}

        <path d={areaStr} fill={`url(#${gradId})`} />
        <path d={lineStr} fill="none" stroke={color} strokeWidth="2" />

        {safeLabels.map((lb, idx) => {
          if (idx % 2 !== 0 && idx !== safeLabels.length - 1) return null
          const lx = padL + (idx / Math.max(safeLabels.length - 1, 1)) * plotW
          return (
            <text
              key={idx}
              x={lx}
              y={H - 7}
              textAnchor="middle"
              fontSize="10"
              fill="#7b8698"
              fontFamily="Consolas, monospace"
            >
              {lb}
            </text>
          )
        })}

        {hoverIdx !== null && pts[hoverIdx] && (
          <g>
            <line
              x1={pts[hoverIdx].x}
              y1={padT}
              x2={pts[hoverIdx].x}
              y2={padT + plotH}
              stroke="#cbd5e1"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
            <circle cx={pts[hoverIdx].x} cy={pts[hoverIdx].y} r="3.5" fill={color} stroke="#fff" strokeWidth="1.5" />
          </g>
        )}

        {pts.map((pt, idx) => {
          const sliceW = plotW / Math.max(pts.length - 1, 1)
          return (
            <rect
              key={idx}
              x={Math.max(padL, pt.x - sliceW / 2)}
              y={padT}
              width={sliceW}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(idx)}
            />
          )
        })}
      </svg>

      {hoverIdx !== null && (
        <div className="pointer-events-none absolute right-3 top-2 rounded-[3px] border border-[#dce2ec] bg-white/95 px-2.5 py-1.5 text-[11px] shadow-sm">
          <div className="mono-num font-medium text-[#181d28]">{safeLabels[hoverIdx] || '-'}</div>
          <div className="mono-num" style={{ color }}>
            {metricLabel}: {safeArr[hoverIdx]}
            {unit}
          </div>
        </div>
      )}
    </div>
  )
}
