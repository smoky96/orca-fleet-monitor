import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { compareVolumes, DEFAULT_DISK_HEALTH, diskSettings, volumeAssessment } from '../panel/disk.mjs'
import { clipText } from './bounds.ts'
import { createProcessRunner, type CommandResult } from './cli.ts'
import { DISK_FS, namesBetter, skippedMount, unescapeMount } from './linux-system.ts'
import { CGROUP_AWK, CGROUP_FILES, CGROUP_LIMIT, parseCgroup, type CgroupSample } from './linux-cgroup.ts'
import { MAX_VOLUMES, VOLUME_NAME_MAX } from './mac-system.ts'
import type { DiskReading, VolumeReading } from './model.ts'
import { isSshAlias } from './parse.ts'
import type { DiskHealthSettings } from './settings.ts'

const DF = '__FLEET_DF__'
const FILES = '__FLEET_NONDIR__'
const LIMIT = 128 * 1024
const ONLY_LINUX = '[ "$(uname -s)" = Linux ] || exit 0'
const DISK_COMMAND = [
  'export LC_ALL=C',
  'cat /proc/self/mountinfo || exit 1',
  'echo __FLEET_DF__',
  'df -PT -B1 2>/dev/null || df -Pk 2>/dev/null || exit 1',
  'echo __FLEET_NONDIR__',
  'while read -r id parent dev root p rest; do [ -d "$(printf \'%b\' "$p")" ] || printf \'%s\\n\' "$p"; done </proc/self/mountinfo'
].join('; ')

export const REMOTE_DISK_COMMAND = [ONLY_LINUX, DISK_COMMAND].join('; ')
const CGROUP = '__FLEET_CGROUP__'
const CGROUP_SEPARATOR = new RegExp('^' + CGROUP + '\\r?\\n', 'm')
// Isolate disk failures so a missing df cannot discard a valid CPU or memory reading.
export const REMOTE_METRICS_COMMAND = [
  ONLY_LINUX,
  '( ' + DISK_COMMAND + ' )',
  'echo ' + CGROUP,
  "LC_ALL=C awk '" + CGROUP_AWK + "' " + CGROUP_FILES.join(' ') + ' 2>/dev/null || :'
].join('; ')

export type RemoteMetrics = { disk: DiskReading | null; cgroup: CgroupSample | null }
export function parseRemoteMetrics(stdout: string, settings = DEFAULT_DISK_HEALTH): RemoteMetrics | null {
  if (Buffer.byteLength(stdout) > LIMIT + CGROUP_LIMIT) return null
  const separator = CGROUP_SEPARATOR.exec(stdout)
  if (!separator) {
    const disk = parseRemoteLinuxDisk(stdout, settings)
    return disk ? { disk, cgroup: null } : null
  }
  const disk = parseRemoteLinuxDisk(stdout.slice(0, separator.index), settings)
  const cgroup = parseCgroup(stdout.slice(separator.index + separator[0].length))
  return disk || cgroup ? { disk, cgroup } : null
}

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

// OpenSSH Host patterns have just two wildcards. Remember the last star so that
// trying a longer match needs neither recursion nor a regex built from config.
function matchesHostPattern(host: string, pattern: string): boolean {
  let nameAt = 0
  let patternAt = 0
  let star = -1
  let starEnd = 0
  while (nameAt < host.length) {
    if (pattern[patternAt] === '*') {
      star = patternAt++
      starEnd = nameAt
    } else if (pattern[patternAt] === '?' || pattern[patternAt] === host[nameAt]) {
      patternAt++
      nameAt++
    } else if (star >= 0) {
      patternAt = star + 1
      nameAt = ++starEnd
    } else return false
  }
  while (pattern[patternAt] === '*') patternAt++
  return patternAt === pattern.length
}

// A quoted argument can contain spaces or a '#'. Only an unquoted comment at
// an argument boundary ends the line, or a later negation could be overlooked.
function configArguments(args: string): string[] {
  const words: string[] = []
  let i = 0
  while (i < args.length) {
    while (args[i] === ' ' || args[i] === '\t') i++
    if (i >= args.length || args[i] === '#') break
    let word = ''
    let quote = ''
    while (i < args.length) {
      const c = args[i++]!
      const next = args[i]
      if (c === '\\' && (next === '\\' || next === '"' || next === "'" || (!quote && next === ' '))) word += args[i++]
      else if (quote) {
        if (c === quote) quote = ''
        else word += c
      } else if (c === '"' || c === "'") quote = c
      else if (c === ' ' || c === '\t') break
      else word += c
    }
    if (quote) return []
    words.push(word)
  }
  return words
}

function hostBlockMatch(host: string, patterns: string[]): 'none' | 'default' | 'specific' {
  let match: 'none' | 'default' | 'specific' = 'none'
  for (const value of patterns) {
    const negated = value.startsWith('!')
    const pattern = (negated ? value.slice(1) : value).toLowerCase()
    if (!matchesHostPattern(host, pattern)) continue
    if (negated) return 'none'
    if (/[^*]/.test(pattern)) match = 'specific'
    else if (match === 'none') match = 'default'
  }
  return match
}

/** Look for a host-specific pattern, following Includes in active blocks within the read budget. */
export async function exactConfigHost(alias: string, directory = path.join(homedir(), '.ssh')): Promise<boolean> {
  const host = alias.toLowerCase()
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
      const directive = /^[ \t]*(Host|Match|Include)(?=[ \t=]|$)[ \t]*=?[ \t]*(.*)$/i.exec(line)
      if (!directive) continue
      const key = directive[1]!.toLowerCase()
      if (key === 'host') {
        const match = hostBlockMatch(host, configArguments(directive[2]!))
        if (match === 'specific') return true
        active = match === 'default'
      } else if (key === 'match') active = false
      else if (active && key === 'include') {
        for (const value of configArguments(directive[2]!)) {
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

type ReadSsh<T> = (
  alias: string, generation: number | null, explicit: boolean, settings: DiskHealthSettings, current: () => boolean
) => Promise<T | null>
export type SshDiskRunner = {
  read: ReadSsh<DiskReading>
  readMetrics: ReadSsh<RemoteMetrics>
  clearRejectedHosts(): void
  stop(): void
}
const HOST_RECHECK_MS = 60_000
const MAX_CHECKED_HOSTS = 256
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
    { maxOutputBytes: LIMIT + CGROUP_LIMIT }
  ),
  configuredHost = exactConfigHost,
  now = () => performance.now()
): SshDiskRunner {
  // Infinity marks a verified alias. All other values are monotonic retry times.
  const checked = new Map<string, number>()
  let rejectionEpoch = 0
  let stopped = false
  const run = async (command: string, alias: string, generation: number | null, explicit: boolean, current: () => boolean) => {
    if (stopped || !current() || !isSshAlias(alias)) return null
    const key = JSON.stringify([alias, generation])
    const cached = checked.get(key)
    if (!explicit && cached !== Infinity) {
      if (cached !== undefined && now() < cached) return null
      const epoch = rejectionEpoch
      const answer = await runner.run(['-G', '--', alias], { timeoutMs: 5000 })
      if (stopped || !current()) return null
      let valid = false
      if (ok(answer)) {
        const host = /^hostname\s+(\S+)$/im.exec(answer.stdout)?.[1]?.toLowerCase()
        const candidate = alias.split('@').at(-1)!.toLowerCase()
        const proxy = /^(?:proxycommand|proxyjump)[ \t]+(?!none\s*$)\S.*$/im.test(answer.stdout)
        valid = !!host && (host !== candidate || proxy || (await configuredHost(candidate)))
      }
      if (stopped || !current()) return null
      // A late failure must not undo a reset or a concurrent successful check.
      if (!valid && (epoch !== rejectionEpoch || checked.get(key) === Infinity)) return null
      checked.delete(key)
      if (checked.size >= MAX_CHECKED_HOSTS) checked.delete(checked.keys().next().value!)
      checked.set(key, valid ? Infinity : now() + HOST_RECHECK_MS)
      if (!valid) return null
    }
    const answer = await runner.run([...SSH_OPTIONS.flatMap((o) => ['-o', o]), '-n', '--', alias, command], {
      timeoutMs: 15_000
    })
    return ok(answer) && current() && !stopped ? answer.stdout : null
  }
  return {
    async read(alias, generation, explicit, settings, current) {
      const stdout = await run(REMOTE_DISK_COMMAND, alias, generation, explicit, current)
      return stdout === null ? null : parseRemoteLinuxDisk(stdout, settings)
    },
    async readMetrics(alias, generation, explicit, settings, current) {
      const stdout = await run(REMOTE_METRICS_COMMAND, alias, generation, explicit, current)
      return stdout === null ? null : parseRemoteMetrics(stdout, settings)
    },
    clearRejectedHosts() {
      rejectionEpoch++
      for (const [key, expires] of checked) if (expires !== Infinity) checked.delete(key)
    },
    stop() {
      stopped = true
      checked.clear()
      runner.stop()
    }
  }
}
