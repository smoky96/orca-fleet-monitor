import { assert, describe, test } from 'orca/testing'
import { DiskAlerts } from '../src/alerts.ts'
import { assessDisk, assessHealth, DEFAULT_DISK_HEALTH, DEFAULT_HEALTH, DISK_GB } from '../src/health.ts'
import { coreColumns, HistoryRing, toColumns } from '../src/history.ts'
import { readSettings } from '../src/settings.ts'
import { mergeMachine } from '../src/merge.ts'
import { statusBarView } from '../src/status-bar.ts'
import { mergeColumns, toFleet } from '../panel/fleet-binding.mjs'
import { setLanguage } from '../panel/i18n.mjs'
import type { DiskReading } from '../src/model.ts'

const volume = (name: string, total: number, free: number, main = false) => ({
  name,
  totalBytes: total * DISK_GB,
  usedBytes: (total - free) * DISK_GB,
  main
})
const disk = (...volumes: ReturnType<typeof volume>[]): DiskReading => ({
  totalBytes: null,
  usedBytes: null,
  readBytesPerSec: null,
  writeBytesPerSec: null,
  volumes
})
const machine = (reading: DiskReading, showDisk = true) =>
  mergeMachine({
    id: 'env',
    name: 'Box',
    kind: 'remote',
    status: 'online',
    now: 1000,
    lastSeenAt: 500,
    latencyMs: 22,
    error: null,
    health: DEFAULT_HEALTH,
    sshDisk: reading,
    showDisk
  })

describe('disk space, health and history', () => {
  test('settings clamp, order only enabled floors, default malformed values and preserve CPU/memory defaults', () => {
    const s = readSettings({
      diskBusyPercent: 150,
      diskCriticalPercent: -2,
      diskStrainedPercent: 80.4,
      diskBusyFreeGb: 8,
      diskStrainedFreeGb: 0,
      diskCriticalFreeGb: 20000,
      showDisk: 'no',
      diskAlerts: false,
      sshDisk: null
    })
    assert.deepEqual(s.diskHealth, {
      percent: { busy: 1, strained: 80, critical: 100 },
      freeGb: { busy: 10000, strained: 0, critical: 8 }
    })
    assert.deepEqual([s.showDisk, s.diskAlerts, s.sshDisk], [true, false, true])
    assert.deepEqual(s.health, DEFAULT_HEALTH)
    assert.deepEqual(readSettings({ diskCriticalFreeGb: Infinity }).diskHealth, DEFAULT_DISK_HEALTH)
  })
  test('inclusive percentage and decimal floors, strict minimum volume size, and disabled floors', () => {
    const pctOnly = readSettings({ diskBusyFreeGb: 0, diskStrainedFreeGb: 0, diskCriticalFreeGb: 0 }).diskHealth
    for (const [free, level] of [
      [21, 'ok'],
      [20, 'busy'],
      [10, 'strained'],
      [5, 'critical']
    ] as const)
      assert.equal(assessDisk(disk(volume('/', 100, free)), pctOnly)?.level, level)
    assert.equal(assessDisk(disk(volume('/', 16, 8)))?.level, 'ok')
    const large = assessDisk(disk(volume('/work', 24, 8)))!
    assert.deepEqual([large.level, large.reason], ['critical', '/work 8 GB free ≤ 8 GB'])
    assert.equal(assessDisk(disk(volume('/', 24, 8)), pctOnly)?.level, 'ok')
  })
  test('selects by severity, bytes free, percentage and main; rejects malformed data', () => {
    assert.equal(assessDisk(disk(volume('small', 1, 0.3), volume('full', 100, 6)))?.name, 'full')
    assert.equal(assessDisk(disk(volume('A', 100, 4), volume('B', 200, 4)))?.name, 'B')
    assert.equal(assessDisk(disk(volume('A', 100, 4), volume('root', 100, 4, true)))?.name, 'root')
    assert.equal(assessDisk(disk(volume('bad', 10, -1))), null)
    assert.equal(assessDisk({ ...disk(), totalBytes: 100, usedBytes: 40 })?.name, 'Startup disk')
    const input = { online: true, cpu: { percent: null, source: null }, memory: null }
    const base = assessHealth(input, DEFAULT_HEALTH)
    for (const enabled of [false, true])
      assert.deepEqual(assessHealth(input, DEFAULT_HEALTH, undefined, { enabled, disk: disk(), settings: DEFAULT_DISK_HEALTH }), base)
  })
  test('SSH leaves Basic, diagnostics and process availability intact; only disk explains the level', () => {
    const d = disk(volume('/work', 269, 5.6))
    const m = machine(d)
    assert.equal(m.tier, 'basic')
    assert.equal(m.orca, null)
    assert.equal(m.processes?.state, 'unavailable')
    assert.equal(m.health.disk, 'critical')
    const status = statusBarView([m])
    assert.match(status.text, /Box critical · Disk/)
    assert.match(status.tooltip, /Disk · \/work · 5\.6 GB free \(98%\)/)
    assert.equal(statusBarView([{ ...m, health: { ...m.health, cpu: 'critical' } }]).text, 'Box critical')
    const off = machine(d, false)
    assert.equal(off.health.disk, undefined)
    assert.equal(off.health.level, 'unknown')
    assert.ok(!/disk/i.test(statusBarView([off], { showDisk: false }).tooltip))
    try {
      setLanguage('zh-CN')
      assert.match(statusBarView([m]).text, /磁盘/)
    } finally {
      setLanguage('en')
    }
  })
  test('status bar fits host limits for ten long machine names with disk readings', () => {
    const base = machine(disk(volume('/work', 269, 5.6)))
    const fleet = Array.from({ length: 10 }, (_, i) => ({
      ...base,
      id: String(i),
      name: 'build-'.repeat(16) + i
    }))
    const { text, tooltip } = statusBarView(fleet)
    assert.ok(text.length <= 64)
    assert.match(tooltip, /Disk · \/work · 5\.6 GB free/)
    assert.equal(tooltip.length, 256)
    assert.ok(tooltip.endsWith('…'))
  })
  test('partial and equal-time disk points preserve CPU, memory and RAM through panel merge; du sheds first', () => {
    const ring = new HistoryRing()
    ring.add({ t: 100, cpu: 14, mem: 70, ram: 83 }, 100)
    ring.recordDisk(30100, 66.666)
    ring.recordDisk(100, 67)
    ring.recordDisk(40000, 68)
    const points = ring.all()
    assert.deepEqual(points[0], { t: 100, cpu: 14, mem: 70, ram: 83, du: 66.7 })
    assert.deepEqual(points[1], { t: 100, cpu: null, mem: null, du: 67 })
    const cols = toColumns(points)
    const merged = mergeColumns(undefined, cols, 1800000)
    assert.deepEqual(
      [merged.cpu, merged.mem, merged.ram, merged.du],
      [
        [14, null],
        [70, null],
        [83, null],
        [67, 68]
      ]
    )
    const first = new HistoryRing()
    first.recordDisk(50, 72)
    first.add({ t: 50, cpu: 12, mem: 33, ram: 40 }, 50)
    assert.deepEqual(first.all(), [{ t: 50, cpu: 12, mem: 33, ram: 40, du: 72 }])
    assert.equal(coreColumns(cols).du, undefined)
    assert.equal(ring.recordDisk(50000, NaN), false)
  })
  test('binding carries thresholds, volume colours, chart bands and minute samples', () => {
    const d = disk(volume('/', 100, 40, true), volume('/work', 30, 8))
    const thresholds = readSettings({ diskBusyPercent: 65 }).diskHealth
    const f = toFleet(
      {
        ready: true,
        showDisk: true,
        thresholds: { ...DEFAULT_HEALTH, disk: thresholds },
        machines: [{ ...machine(d), history: { t: [60000, 120000], cpu: [null, null], mem: [null, null], du: [70, 73.3] } }]
      } as never,
      120000
    )
    const m = f.machines[0]!.disk!
    assert.deepEqual([f.showDisk, m.tightest?.name, m.volumes[1]?.freeBytes, m.volumes[1]?.tone], [true, '/work', 8e9, 'critical'])
    assert.equal(m.rule[0]?.at, 65)
    assert.equal(m.stats?.peak, 73.3)
    assert.ok(m.trend.points.length)
  })
})

describe('DiskAlerts', () => {
  const alerts = () => {
    let now = 0,
      enabled = true
    const state = new DiskAlerts({ now: () => now, enabled: () => enabled })
    return {
      feed(at: number, pct: number) {
        now = at
        return state.observe({ id: 'box', name: 'Lab\nBox', at, volume: assessDisk(disk(volume('/work', 1000, 1000 - 10 * pct)))! })
      },
      enable(value: boolean) {
        enabled = value
      }
    }
  }
  test('two new strained samples, three-minute gap, critical escalation and ten-minute reminders', () => {
    const a = alerts()
    assert.equal(a.feed(0, 92), null)
    assert.equal(a.feed(0, 92), null)
    assert.equal(a.feed(181000, 92), null)
    assert.equal(a.feed(241000, 92)?.kind, 'strained')
    const first = a.feed(301000, 98)!
    assert.equal(first.kind, 'critical')
    assert.match(first.title, /Lab Box/)
    assert.match(first.body, /\/work.*20 GB free of 1 TB.*98%/)
    assert.equal(a.feed(900999, 98), null)
    assert.equal(a.feed(901000, 98)?.kind, 'reminder')
  })
  test('an hour permits three strained notices and six total across separate episodes', () => {
    const s = alerts()
    let time = 0
    let strained = 0
    let critical = 0
    for (let i = 0; i < 4; i++) {
      s.feed(time, 92)
      if (s.feed(time + 60000, 92)) strained++
      s.feed(time + 61000, 30)
      s.feed(time + 181000, 30)
      time += 182000
    }
    for (let i = 0; i < 5; i++) {
      if (s.feed(time, 98)) critical++
      s.feed(time + 1000, 30)
      s.feed(time + 121000, 30)
      time += 122000
    }
    assert.deepEqual([strained, critical], [3, 3])
  })
  test('disabling consumes no quota, recovery requires two minutes and critical reminders cap at five', () => {
    const a = alerts()
    a.enable(false)
    assert.equal(a.feed(0, 98), null)
    a.enable(true)
    assert.equal(a.feed(1000, 98)?.kind, 'critical')
    for (let i = 1; i <= 4; i++) assert.equal(a.feed(1000 + i * 600000, 98)?.kind, 'reminder')
    assert.equal(a.feed(3001000, 98), null)
    assert.equal(a.feed(3601000, 98)?.kind, 'reminder')
    const b = alerts()
    assert.equal(b.feed(0, 98)?.kind, 'critical')
    b.feed(1000, 20)
    b.feed(120999, 20)
    assert.equal(b.feed(121000, 98), null)
    b.feed(130000, 20)
    b.feed(250000, 20)
    assert.equal(b.feed(251000, 98)?.kind, 'critical')
  })
})
