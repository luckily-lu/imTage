import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

const numFmt = new Intl.NumberFormat('zh-CN')

export function fmtNum(n: number | null | undefined): string {
  const v = Number(n)
  if (!Number.isFinite(v)) return '0'
  return numFmt.format(Math.round(v))
}

export function fmtTagNum(n: number | null | undefined): string {
  const v = Number(n) || 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (v >= 10_000) return `${(v / 10_000).toFixed(1).replace(/\.0$/, '')}万`
  return fmtNum(v)
}

export function fmtBytes(bytes: number | null | undefined, options?: { emptyZero?: boolean }): string {
  const v = Number(bytes) || 0
  if (v <= 0) return options?.emptyZero ? '' : '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = v
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  const fixed = idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2
  return `${val.toFixed(fixed)} ${units[idx]}`
}

export function fmtDuration(sec: number | null | undefined): string {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const remS = s % 60
  if (m < 60) return `${m} 分${remS ? ` ${remS} 秒` : ''}`
  const h = Math.floor(m / 60)
  const remM = m % 60
  return `${h} 小时${remM ? ` ${remM} 分` : ''}`
}

export function fmtPath(p: string | null | undefined): string {
  const s = String(p || '')
  if (s.startsWith('\\\\?\\UNC\\')) return '\\\\' + s.slice(8)
  if (s.startsWith('\\\\?\\')) return s.slice(4)
  return s
}

export function randomKey(): string {
  const buf = new Uint32Array(4)
  crypto.getRandomValues(buf)
  return Array.from(buf, (n) => n.toString(16).padStart(8, '0')).join('')
}

export function normTagKey(v: string | null | undefined): string {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
}

export function fmtDate(ts: number | string | null | undefined): string {
  if (!ts) return ''
  const d = typeof ts === 'number' ? new Date(ts > 1e12 ? ts : ts * 1000) : new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}/${m}/${day}`
}
