// Shared by the worker and the browser so a volume has one level on every surface.
import { t } from './i18n.mjs'

export const DISK_GB = 1e9
export const DEFAULT_DISK_HEALTH = Object.freeze({
  percent: Object.freeze({ busy: 80, strained: 90, critical: 95 }),
  freeGb: Object.freeze({ busy: 25, strained: 15, critical: 8 })
})
const levels = ['busy', 'strained', 'critical']

export function diskSettings(raw = {}) {
  const ordered = (group, min, max, direction) => {
    const values = levels.map((key) => {
      const value = raw?.[group]?.[key]
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : DEFAULT_DISK_HEALTH[group][key]
    })
    const active = values.filter(Boolean).sort((a, b) => direction * (a - b))
    return Object.fromEntries(levels.map((key, i) => [key, values[i] === 0 ? 0 : active.shift()]))
  }
  return { percent: ordered('percent', 1, 100, 1), freeGb: ordered('freeGb', 0, 10000, -1) }
}

export function diskSize(bytes, compact = false) {
  if (bytes >= 1e12 - 5e8) return Number((bytes / 1e12).toFixed(2)) + (compact ? 'T' : ' TB')
  return Number((bytes / DISK_GB).toFixed(bytes < 10 * DISK_GB ? 1 : 0)) + (compact ? 'G' : ' GB')
}

export function volumeAssessment(v, settings) {
  if (
    !v ||
    !Number.isFinite(v.totalBytes) ||
    !Number.isFinite(v.usedBytes) ||
    v.totalBytes <= 0 ||
    v.usedBytes < 0 ||
    v.usedBytes > v.totalBytes
  )
    return null
  const freeBytes = v.totalBytes - v.usedBytes
  const usedPct = 100 * (v.usedBytes / v.totalBytes)
  let level = 'ok'
  let reason = ''
  for (const key of levels) {
    const pct = settings.percent[key]
    const floor = settings.freeGb[key]
    if (usedPct >= pct) {
      level = key
      reason = t('disk.reasonPct', { name: v.name, pct: Math.round(usedPct), at: pct })
    } else if (floor > 0 && v.totalBytes > 2 * floor * DISK_GB && freeBytes <= floor * DISK_GB) {
      level = key
      reason = t('disk.reasonFree', { name: v.name, free: diskSize(freeBytes), at: diskSize(floor * DISK_GB) })
    }
  }
  return {
    name: v.name,
    main: v.main === true,
    totalBytes: v.totalBytes,
    usedBytes: v.usedBytes,
    freeBytes,
    usedPct,
    level,
    tone: level,
    reason
  }
}

export function compareVolumes(a, b) {
  return (
    levels.indexOf(b.level) - levels.indexOf(a.level) ||
    a.freeBytes - b.freeBytes ||
    b.usedPct - a.usedPct ||
    Number(b.main) - Number(a.main)
  )
}

export function assessDisk(disk, settings = DEFAULT_DISK_HEALTH) {
  if (!disk) return null
  const candidates = disk.volumes?.length ? disk.volumes : [{ ...disk, name: t('act.startupDisk'), main: true }]
  const thresholds = diskSettings(settings)
  let tightest = null
  for (const candidate of candidates) {
    const volume = volumeAssessment(candidate, thresholds)
    if (volume && (!tightest || compareVolumes(volume, tightest) < 0)) tightest = volume
  }
  return tightest
}
