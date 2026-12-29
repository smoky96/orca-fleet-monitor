import { execFile } from 'node:child_process'
import { MAX_CORES } from './bounds.ts'

export type CgroupMemory = { total: number; used: number; available: number; percent: number }
export type CgroupCpu = { cores: number; usageNs: bigint | null; uptimeNs: bigint | null }
export type CgroupSample = { memory: CgroupMemory | null; cpu: CgroupCpu | null }
export type CgroupReading = { memory: CgroupMemory | null; cpu: { cores: number; percent: number | null } | null }

export function boundCgroupCpu(cpu: CgroupCpu, hostCores?: number): CgroupCpu {
  const cores = Math.min(cpu.cores, MAX_CORES, hostCores && hostCores > 0 ? hostCores : Infinity)
  return { ...cpu, cores }
}

export function cgroupCpuPercent(previous: CgroupCpu | null, current: CgroupCpu): number | null {
  if (!previous || previous.cores !== current.cores || previous.usageNs === null || previous.uptimeNs === null ||
      current.usageNs === null || current.uptimeNs === null) return null
  const usage = current.usageNs - previous.usageNs
  const elapsed = current.uptimeNs - previous.uptimeNs
  if (usage < 0n || elapsed <= 0n) return null
  return Math.min(100, Number(usage) / Number(elapsed) / current.cores * 100)
}

// One POSIX awk process reads the same kernel files locally and over SSH. Controller paths
// stay inside awk (never interpreted by the shell). Only selected counters cross the wire.
export const CGROUP_FILES = ['/proc/self/cgroup', '/proc/self/mountinfo', '/proc/meminfo', '/proc/uptime', '/proc/stat']
export const CGROUP_AWK = String.raw`
function unescape(s) {
  gsub(/\\040/, " ", s); gsub(/\\011/, "\t", s); gsub(/\\012/, "\n", s); gsub(/\\134/, "\\", s)
  return s
}
function mounted(controller, root, mount,    path, suffix) {
  if (!(controller in member)) return
  path = member[controller]
  if (root !~ /^\// || mount !~ /^\// || path !~ /^\// || path ~ /\/(\.\.?)(\/|$)/) return
  if (path == root) suffix = ""
  else if (root == "/") suffix = path
  else if (index(path, root "/") == 1) suffix = substr(path, length(root) + 1)
  else return
  # Prefer a mount exposing more of the ancestors that may enforce a tighter limit.
  if (controller in base && length(root) >= depth[controller]) return
  depth[controller] = length(root); base[controller] = mount
  dir[controller] = (mount == "/" && suffix != "" ? "" : mount) suffix
}
FILENAME == ARGV[1] {
  # A cgroup name may itself contain a colon.
  if (!match($0, /^[0-9]+:[^:]*:/)) next
  path = substr($0, RLENGTH + 1); split($0, parts, ":")
  if (parts[1] == "0" && parts[2] == "") member["v2"] = path
  n = split(parts[2], names, ",")
  for (i = 1; i <= n; ++i) member[names[i]] = path
  if (membershipBytes + length($0) < 2048) { print "member", $0; membershipBytes += length($0) + 8 }
  next
}
FILENAME == ARGV[2] {
  for (i = 7; i <= NF && $i != "-"; ++i) {}
  type = $(i+1)
  if (type == "cgroup2") mounted("v2", unescape($4), unescape($5))
  if (type == "cgroup") {
    n = split($(i+3), names, ",")
    for (j = 1; j <= n; ++j) if (names[j] ~ /^(memory|cpu|cpuacct)$/) mounted(names[j], unescape($4), unescape($5))
  }
  next
}
FILENAME == ARGV[3] && $1 == "MemTotal:" && $3 == "kB" { print "hostKiB", $2 }
FILENAME == ARGV[4] && FNR == 1 { print "uptime", $1 }
FILENAME == ARGV[5] && $1 ~ /^cpu[0-9]+$/ { ++hostCores }
function first(file,    value, ok) {
  ok = (getline value < file); close(file)
  return ok > 0 ? value : ""
}
function statFields(file, allowed,    line, field) {
  while ((getline line < file) > 0) {
    split(line, field); if (field[1] ~ allowed) print field[1], field[2]
  }
  close(file)
}
function parent(path) { sub(/\/[^\/]*$/, "", path); return path == "" ? "/" : path }
function memory(controller,    p, v2, limit, bestMem) {
  if (!(controller in dir)) return
  p = dir[controller]; v2 = controller == "v2"
  print "usage", first(p (v2 ? "/memory.current" : "/memory.usage_in_bytes"))
  statFields(p "/memory.stat", v2 ? "^inactive_file$" : "^(inactive_file|total_inactive_file|hierarchical_memory_limit)$")
  while (1) {
    limit = first(p (v2 ? "/memory.max" : "/memory.limit_in_bytes"))
    if (limit ~ /^[0-9]+$/ && limit + 0 > 0 && (!bestMem || limit + 0 < bestMem + 0)) bestMem = limit
    if (!v2 || p == base[controller]) break
    p = parent(p)
  }
  if (bestMem) print "limit", bestMem
}
function cpu(controller,    p, v2, pair, ratio, bestCpu, quota, period) {
  if (!(controller in dir)) return
  p = dir[controller]; v2 = controller == "v2"
  while (1) {
    if (v2) split(first(p "/cpu.max"), pair)
    else { pair[1] = first(p "/cpu.cfs_quota_us"); pair[2] = first(p "/cpu.cfs_period_us") }
    if (pair[1] ~ /^[0-9]+$/ && pair[2] ~ /^[0-9]+$/ && pair[1] + 0 > 0 && pair[2] + 0 > 0) {
      ratio = pair[1] / pair[2]
      if (!bestCpu || ratio < bestCpu) { bestCpu = ratio; quota = pair[1]; period = pair[2] }
    }
    if (p == base[controller]) break
    p = parent(p)
  }
  if (bestCpu) {
    print "quota", quota; print "period", period
    if (v2) statFields(dir[controller] "/cpu.stat", "^usage_usec$")
    else if ("cpuacct" in dir) print "usage_ns", first(dir["cpuacct"] "/cpuacct.usage")
  }
}
END {
  if (hostCores) print "hostCores", hostCores
  if ("memory" in dir || "cpu" in dir) { print "v1"; memory("memory"); cpu("cpu") }
  if ("v2" in dir) { print "v2"; memory("v2"); cpu("v2") }
}
`

export const CGROUP_LIMIT = 8 * 1024

export function parseCgroup(text: string): CgroupSample | null {
  if (Buffer.byteLength(text) > CGROUP_LIMIT) return null
  const legacy = new Map<string, string>()
  const unified = new Map<string, string>()
  let fields = legacy
  for (const line of text.split(/\r?\n/)) {
    if (line === 'v1') fields = legacy
    else if (line === 'v2') fields = unified
    else {
      const pair = /^(\w+) ([0-9]{1,20}(?:\.[0-9]{1,9})?)$/.exec(line)
      if (pair) fields.set(pair[1]!, pair[2]!)
    }
  }
  const hostBytes = Number(legacy.get('hostKiB')) * 1024
  const hostCores = Number(legacy.get('hostCores'))
  const [seconds, fraction = ''] = (legacy.get('uptime') ?? '').split('.')
  const time = seconds ? BigInt(seconds) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0')) : null
  // Keep each hierarchy's accounting and limits together. On hybrid hosts either controller
  // may exist only on the unified mount. Unsectioned records are from the original probe.
  const v1 = parseController(legacy, hostBytes, hostCores, time)
  const v2 = unified.size ? parseController(unified, hostBytes, hostCores, time) : null
  const memory = v1.memory ?? v2?.memory ?? null
  const cpu = v1.cpu ?? v2?.cpu ?? null
  return memory || cpu ? { memory, cpu } : null
}

function parseController(fields: Map<string, string>, hostBytes: number, hostCores: number, uptimeNs: bigint | null): CgroupSample {
  const integer = (key: string): bigint | null => {
    const raw = fields.get(key)
    return raw && /^\d+$/.test(raw) ? BigInt(raw) : null
  }
  const value = (key: string): number => Number(integer(key) ?? NaN)
  const limits = [value('limit'), value('hierarchical_memory_limit')].filter(n => n > 0 && n < 2 ** 50)
  const total = Math.min(...limits)
  const inactive = fields.has('total_inactive_file') ? value('total_inactive_file') : value('inactive_file')
  const usage = value('usage')
  let memory: CgroupMemory | null = null
  if (Number.isFinite(total) && !(hostBytes > 0 && total >= hostBytes) && Number.isSafeInteger(usage) && Number.isSafeInteger(inactive)) {
    const used = Math.max(0, usage - inactive)
    memory = { total, used, available: Math.max(0, total - used), percent: Math.min(100, used / total * 100) }
  }
  let cpu: CgroupCpu | null = null
  const quota = value('quota')
  const period = value('period')
  if (quota > 0 && period > 0) {
    const usec = integer('usage_usec')
    cpu = boundCgroupCpu({ cores: quota / period, usageNs: usec === null ? integer('usage_ns') : usec * 1000n, uptimeNs }, hostCores)
  }
  return { memory, cpu }
}

export function readLocalCgroup(): Promise<CgroupSample | null> {
  return new Promise(resolve => {
    execFile('awk', [CGROUP_AWK, ...CGROUP_FILES], { timeout: 1000, maxBuffer: CGROUP_LIMIT, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout) => resolve(error ? null : parseCgroup(stdout)))
  })
}
