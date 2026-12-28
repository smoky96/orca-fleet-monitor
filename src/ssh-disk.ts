import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { compareVolumes, DEFAULT_DISK_HEALTH, diskSettings, volumeAssessment } from '../panel/disk.mjs'
import { clipText } from './bounds.ts'
import { createProcessRunner, type CommandResult } from './cli.ts'
import { DISK_FS, namesBetter, skippedMount, unescapeMount } from './linux-system.ts'
import { MAX_VOLUMES, VOLUME_NAME_MAX } from './mac-system.ts'
import type { DiskReading, VolumeReading } from './model.ts'
import { isSshAlias } from './parse.ts'
import type { DiskHealthSettings } from './settings.ts'

const DF = '__FLEET_DF__'
const FILES = '__FLEET_NONDIR__'
const LIMIT = 128 * 1024
export const REMOTE_DISK_COMMAND = [
  '[ "$(uname -s)" = Linux ] || exit 0',
  'export LC_ALL=C',
  'cat /proc/self/mountinfo || exit 1',
  'echo __FLEET_DF__',
  'df -PT -B1 2>/dev/null || df -Pk 2>/dev/null || exit 1',
  'echo __FLEET_NONDIR__',
  'while read -r id parent dev root p rest; do [ -d "$(printf \'%b\' "$p")" ] || printf \'%s\\n\' "$p"; done </proc/self/mountinfo'
].join('; ')

type Mount = { device: string; source: string; type: string; root: string; path: string }
type Volume = Mount & VolumeReading

export function parseRemoteLinuxDisk(stdout: string, settings = DEFAULT_DISK_HEALTH): DiskReading | null {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > LIMIT) return null
  const lines = stdout.split(/\r?\n/)
  const df = lines.indexOf(DF)
  const files = lines.indexOf(FILES)
  if (df < 1 || files <= df + 1 || lines.lastIndexOf(DF) !== df || lines.lastIndexOf(FILES) !== files) return null
  const excluded = new Set(lines.slice(files + 1).map(unescapeMount))
  const mounts = new Map<string, Mount>()
  for (const line of lines.slice(0, df)) {
    const f = line.split(' ')
    const sep = f.indexOf('-', 6)
    if (sep < 0 || !/^\d+:\d+$/.test(f[2] ?? '') || !f[3] || !f[4] || !f[5] || !f[sep + 1] || !f[sep + 2] || !f[sep + 3]) continue
    if (!/^\d+$/.test(f[0] ?? '') || !/^\d+$/.test(f[1] ?? '') || !f[3].startsWith('/')) continue
    const place = unescapeMount(f[4])
    const type = f[sep + 1]!
    const source = unescapeMount(f[sep + 2]!)
    mounts.delete(place)
    if (!place.startsWith('/') || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(place) || excluded.has(place) || skippedMount(place))
      continue
    const writable = [f[5], f[sep + 3]!].every((options) => {
      const flags = options.split(',')
      return flags.includes('rw') && !flags.includes('ro')
    })
    if (!writable) continue
    if (
      !(type === 'overlay' && place === '/') &&
      (!DISK_FS.has(type) || (type !== 'zfs' && (!source.startsWith('/dev/') || /^\/dev\/(loop|ram|zram)\d/.test(source))))
    )
      continue
    mounts.set(place, { device: f[2]!, source, type, root: unescapeMount(f[3]), path: place })
  }
  const header = lines[df + 1] ?? ''
  const bytes = /^Filesystem\s+Type\s+1B?-blocks\s/.test(header)
  if (!bytes && !/^Filesystem\s+(?:1024-blocks|1K-blocks)\s/.test(header)) return null
  const typedRow = /^(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\/.*)$/
  const blockRow = /^(\S+)\s+()(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\/.*)$/
  const volumes: Volume[] = []
  for (const line of lines.slice(df + 2, files)) {
    const row = (bytes ? typedRow : blockRow).exec(line)
    if (!row) continue
    const mount = mounts.get(row[6]!) ?? mounts.get(unescapeMount(row[6]!))
    if (!mount || mount.source !== unescapeMount(row[1]!) || (bytes && mount.type !== row[2])) continue
    const [total, used, avail] = row.slice(3, 6).map((v) => Number(v) * (bytes ? 1 : 1024)) as [number, number, number]
    if (![total, used, avail].every(Number.isSafeInteger) || total <= 0 || used > total || avail > total) continue
    const volume = {
      ...mount,
      name: clipText(mount.path, VOLUME_NAME_MAX),
      totalBytes: total,
      usedBytes: total - avail,
      main: mount.path === '/'
    }
    const i = volumes.findIndex((v) => v.source === mount.source || v.device === mount.device)
    if (i < 0) volumes.push(volume)
    else if (namesBetter(mount, volumes[i]!, '/')) volumes[i] = volume
  }
  if (!volumes.length) return null
  const thresholds = diskSettings(settings)
  const tightest = volumes
    .map((volume) => ({ volume, assessment: volumeAssessment(volume, thresholds)! }))
    .reduce((best, candidate) => (compareVolumes(candidate.assessment, best.assessment) < 0 ? candidate : best)).volume
  volumes.sort(
    (a, b) =>
      Number(b.main) - Number(a.main) ||
      Number(b === tightest) - Number(a === tightest) ||
      b.totalBytes - a.totalBytes ||
      a.path.localeCompare(b.path)
  )
  const kept = volumes
    .slice(0, MAX_VOLUMES)
    .map(({ name, usedBytes, totalBytes, main }) => ({ name, usedBytes, totalBytes, ...(main ? { main } : {}) }))
  const { totalBytes, usedBytes } = kept[0]!
  return { totalBytes, usedBytes, volumes: kept, readBytesPerSec: null, writeBytesPerSec: null }
}

export function hostMappings(raw = ''): Map<string, string> {
  const map = new Map<string, string>()
  for (const pair of raw.split(/[,\n]/)) {
    const fields = pair.split('=').map((s) => s.trim())
    if (fields.length === 2 && fields[0] && isSshAlias(fields[1])) map.set(fields[0], fields[1])
  }
  return map
}

/** Read bounded regular files, following Includes rooted at the user's SSH directory. */
export async function exactConfigHost(alias: string, directory = path.join(homedir(), '.ssh')): Promise<boolean> {
  const visited = new Set<string>()
  let remaining = LIMIT
  const read = async (file: string, depth: number): Promise<boolean> => {
    if (depth > 5 || visited.size >= 48 || visited.has(file) || remaining <= 0) return false
    visited.add(file)
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null)
    if (!handle) return false
    let data: string
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > remaining) return false
      const buf = Buffer.alloc(stat.size)
      const { bytesRead } = await handle.read(buf)
      remaining -= bytesRead
      data = buf.toString('utf8', 0, bytesRead)
    } finally {
      await handle.close()
    }
    let active = true
    for (const line of data.split(/\r?\n/)) {
      const tokens =
        line
          .replace(/\s+#.*$/, '')
          .trim()
          .match(/"[^"]*"|[^\s=]+/g) ?? []
      const [key, ...values] = tokens.map((v) => v.replace(/^"|"$/g, ''))
      if (key?.toLowerCase() === 'host') {
        const names = values.map((v) => v.toLowerCase())
        if (names.includes(alias.toLowerCase()) && !names.some((n) => n.startsWith('!'))) return true
        active = names.includes('*') && !names.some((n) => n.startsWith('!'))
      } else if (key?.toLowerCase() === 'match') active = false
      else if (active && key?.toLowerCase() === 'include') {
        for (const value of values) {
          const pattern = value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : path.resolve(directory, value)
          if (pattern.includes('**')) continue
          for await (const entry of fs.glob(pattern)) {
            if (visited.size >= 48) break
            if (await read(entry, depth + 1)) return true
          }
        }
      }
    }
    return false
  }
  return read(path.join(directory, 'config'), 0).catch(() => false)
}

export type SshDiskRunner = {
  read(
    alias: string,
    generation: number | null,
    explicit: boolean,
    settings: DiskHealthSettings,
    current: () => boolean
  ): Promise<DiskReading | null>
  stop(): void
}
const ok = (result: CommandResult) => result.code === 0 && !result.truncated && !result.timedOut && !result.spawnError
const SSH_OPTIONS = [
  'BatchMode=yes',
  'StrictHostKeyChecking=yes',
  'UpdateHostKeys=no',
  'ConnectTimeout=5',
  'ServerAliveInterval=3',
  'ServerAliveCountMax=1',
  'ClearAllForwardings=yes',
  'ForwardAgent=no',
  'ForwardX11=no'
]
export function createSshDiskRunner(
  runner = createProcessRunner(
    () =>
      process.platform === 'win32'
        ? path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
        : '/usr/bin/ssh',
    { maxOutputBytes: LIMIT }
  ),
  exact = exactConfigHost
): SshDiskRunner {
  const checked = new Map<string, boolean>()
  let stopped = false
  return {
    async read(alias, generation, explicit, settings, current) {
      if (stopped || !current() || !isSshAlias(alias)) return null
      const key = JSON.stringify([alias, generation])
      if (!explicit && !checked.has(key)) {
        const answer = await runner.run(['-G', '--', alias], { timeoutMs: 5000 })
        if (!ok(answer) || stopped || !current()) return null
        const host = /^hostname\s+(\S+)$/im.exec(answer.stdout)?.[1]?.toLowerCase()
        const candidate = alias.split('@').at(-1)!.toLowerCase()
        const proxy = /^(?:proxycommand|proxyjump)[ \t]+(?!none\s*$)\S.*$/im.test(answer.stdout)
        const valid = !!host && (host !== candidate || proxy || (await exact(candidate)))
        if (checked.size >= 256) checked.delete(checked.keys().next().value!)
        checked.set(key, valid)
      }
      if (stopped || !current() || (!explicit && !checked.get(key))) return null
      const answer = await runner.run([...SSH_OPTIONS.flatMap((o) => ['-o', o]), '-n', '--', alias, REMOTE_DISK_COMMAND], {
        timeoutMs: 15_000
      })
      return ok(answer) && current() && !stopped ? parseRemoteLinuxDisk(answer.stdout, settings) : null
    },
    stop() {
      stopped = true
      checked.clear()
      runner.stop()
    }
  }
}
