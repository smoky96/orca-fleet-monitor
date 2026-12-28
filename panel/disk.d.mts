import type { DiskReading, HealthLevel, VolumeReading } from '../src/model.ts'
import type { DiskHealthSettings } from '../src/settings.ts'
export const DISK_GB: number
export const DEFAULT_DISK_HEALTH: DiskHealthSettings
export type DiskVolume = VolumeReading & {
  main: boolean
  freeBytes: number
  usedPct: number
  level: HealthLevel
  tone: HealthLevel
  reason: string
}
export function diskSettings(raw?: Partial<{ percent: Record<string, unknown>; freeGb: Record<string, unknown> }>): DiskHealthSettings
export function diskSize(bytes: number, compact?: boolean): string
export function volumeAssessment(v: VolumeReading, settings: DiskHealthSettings): DiskVolume | null
export function compareVolumes(a: DiskVolume, b: DiskVolume): number
export function assessDisk(disk: DiskReading | null | undefined, settings?: DiskHealthSettings): DiskVolume | null
