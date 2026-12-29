import { assert, describe, test } from 'orca/testing'
import { encodeBeacon } from '../src/beacon.ts'
import { FleetPoller } from '../src/poller.ts'
import { createSshDiskRunner, type SshDiskRunner } from '../src/ssh-disk.ts'
import type { CgroupSample } from '../src/linux-cgroup.ts'
import type { DiskSample, MemoryReading } from '../src/alerts.ts'
import type { DiskReading, LocalSample } from '../src/model.ts'
import { readSettings } from '../src/settings.ts'
import { diagnosticsFor, envelope, flush, localSample, machineOf, okResult } from './helpers.ts'

const disk: DiskReading = { totalBytes: 100e9, usedBytes: 97e9, readBytesPerSec: null, writeBytesPerSec: null }
function simulate(count = 1, sshRunner?: SshDiskRunner, hostMemoryPercent = 40) {
  let now = 1800000000000,
    paused = false,
    sample: LocalSample | null = null,
    stopped = false,
    updates = 0,
    hosts = 0
  const envs = Array.from({ length: count }, (_, i) => ({
    id: 'env-' + i,
    name: 'Machine ' + i,
    runtimeId: 'rt-' + i,
    hostPlatform: 'linux',
    orcadDeployment: { sshTargetId: 'id-' + i, sshTargetGeneration: 1 }
  }))
  const reads: DiskSample[] = []
  const memoryReads: MemoryReading[] = []
  const pending: { alias: string; generation: number | null; at: number; resolve: (disk: DiskReading | null, cgroup?: CgroupSample | null) => void }[] = []
  let plugin = false
  let seq = 0
  let hostsAvailable = true
  let spaceAt = now
  const history = () =>
    poller
      .entries()
      .find((e) => e.state.id === 'env-0')!
      .history.all()
  const poller = new FleetPoller(
    {
      now: () => now,
      localName: () => 'local',
      localSample: () => sample,
      pluginId: 'fleet-monitor',
      idleWhenSlow: () => paused,
      onChange: () => {
        updates++
      },
      onDiskReading: (r) => reads.push(r),
      onMemoryReading: (r) => memoryReads.push(r),
      async run(args) {
        if (args[0] === 'environment') return okResult(envelope({ environments: envs }))
        if (args[0] === 'host') {
          hosts++
          return okResult(
            envelope({
              hosts: [
                { kind: 'local', machineName: 'local' },
                ...(hostsAvailable ? envs : []).map((e) => ({ kind: 'ssh', id: e.orcadDeployment.sshTargetId, name: 'host-' + e.id }))
              ]
            })
          )
        }
        if (args[0] === 'diagnostics')
          return okResult(diagnosticsFor({ collectedAt: now, memoryPercent: hostMemoryPercent, runtimeId: 'runtime-' + machineOf([...args]) }))
        if (args[0] === 'plugin' && args[1] === 'logs') {
          const line = encodeBeacon(
            localSample({ t: now, system: { disk: { ...disk, spaceAgeMs: now - spaceAt }, net: null, gpu: null, battery: null } }),
            { run: 'r', seq: ++seq, intervalMs: 5000 }
          )
          return okResult(envelope({ pluginKey: args[2], lines: [{ ts: now, level: 'info', line }] }))
        }
        return okResult(
          envelope(
            args[0] === 'plugin'
              ? { plugins: plugin ? [{ pluginKey: 'local.fleet-monitor', status: 'running' }] : [] }
              : { version: '1.4.324' }
          )
        )
      },
      sshRunner: sshRunner ?? {
        read: async () => { throw new Error('poller must use the combined probe') },
        readMetrics: (alias, generation) => new Promise(resolve => pending.push({ alias, generation, at: now,
          resolve: (disk, cgroup = null) => resolve(disk || cgroup ? { disk, cgroup } : null) })),
        clearRejectedHosts() {},
        stop() {
          stopped = true
          for (const p of pending) p.resolve(null)
        }
      }
    },
    readSettings({})
  )
  return {
    poller,
    envs,
    pending,
    reads,
    history,
    memoryReads,
    now: () => now,
    updates: () => updates,
    hosts: () => hosts,
    stopped: () => stopped,
    publish: () => {
      plugin = true
      spaceAt = now
    },
    refreshSpace: () => {
      spaceAt = now
    },
    hostsAvailable: (value: boolean) => {
      hostsAvailable = value
    },
    pause: () => {
      paused = true
    },
    advance: async (ms: number) => {
      now += ms
      poller.tick()
      await flush()
    },
    local(age: number) {
      sample = localSample({ t: now, system: { disk: { ...disk, spaceAgeMs: age }, net: null, gpu: null, battery: null } })
      poller.onLocalSample()
    }
  }
}

describe('Basic Linux SSH scheduling', () => {
  test('retry, settings refresh and target generation changes clear cached validation failures', async () => {
    for (const trigger of ['retry', 'settings', 'generation']) {
      let checks = 0, connections = 0, configured = false
      const runner = createSshDiskRunner({
        async run(args) {
          if (args[0] === '-G') {
            checks++
            return okResult('hostname host-env-0')
          }
          connections++
          return okResult('')
        },
        stop() {},
        running: () => 0
      }, async () => configured, () => 0)
      const s = simulate(1, runner)
      try {
        s.poller.heartbeat()
        await s.poller.whenIdle()
        assert.deepEqual([checks, connections], [1, 0])
        configured = true
        if (trigger === 'retry') s.poller.retry('env-0')
        else if (trigger === 'settings') {
          s.poller.updateSettings(readSettings({}))
          await s.advance(60_000)
        } else {
          s.envs[0]!.orcadDeployment.sshTargetGeneration = 2
          await s.advance(30_000)
        }
        await s.poller.whenIdle()
        assert.deepEqual([checks, connections], [2, 1], trigger)
        if (trigger === 'generation') {
          // The key has changed. Check that the old generation's rejection was also cleared.
          await runner.read('host-env-0', 1, false, readSettings({}).diskHealth, () => true)
          assert.deepEqual([checks, connections], [3, 2])
        }
      } finally {
        s.poller.stop()
      }
    }
  })
  test('two independent SSH reads leave diagnostics available and disk completion only fills du', async () => {
    const s = simulate(3)
    s.poller.heartbeat()
    await flush()
    assert.equal(s.pending.length, 2)
    assert.equal(s.poller.stateOf('env-2')?.status, 'online')
    const old = s.poller.stateOf('env-0')!
    const points = s.history().map(({ t, cpu, mem }) => ({ t, cpu, mem }))
    s.pending[0]!.resolve(disk)
    await flush()
    assert.equal(s.pending.length, 3)
    const fresh = s.poller.stateOf('env-0')!
    assert.equal(fresh.tier, 'basic')
    assert.equal(fresh.health.disk, 'critical')
    assert.deepEqual([fresh.lastSeenAt, fresh.latencyMs, fresh.orca], [old.lastSeenAt, old.latencyMs, old.orca])
    assert.deepEqual(
      s.history().map(({ t, cpu, mem }) => ({ t, cpu, mem })),
      points
    )
    assert.equal(s.history().at(-1)?.du, 97)
    assert.equal(s.reads.length, 1)
    let idle = false
    const waiting = s.poller.whenIdle().then(() => {
      idle = true
    })
    await flush()
    assert.equal(idle, false)
    s.poller.stop()
    await waiting
    assert.ok(s.stopped())
  })
  test('failures wait 60, 120, 240 and 300 seconds across mode transitions; retry is immediate', async () => {
    const s = simulate()
    s.poller.heartbeat()
    await flush()
    for (const delay of [60000, 120000, 240000, 300000]) {
      const n = s.pending.length
      s.pending.at(-1)!.resolve(null)
      await flush()
      await s.advance(delay - 1)
      s.poller.heartbeat()
      await flush()
      assert.equal(s.pending.length, n)
      await s.advance(1)
      assert.equal(s.pending.length, n + 1)
    }
    s.pending.at(-1)!.resolve(null)
    await flush()
    s.poller.retry('env-0')
    await flush()
    assert.equal(s.pending.at(-1)!.at, s.now())
    assert.equal(s.reads.length, 0)
    s.poller.stop()
  })
  test('TTL expires once during idle after sleep without refreshing diagnostics or memory', async () => {
    const s = simulate()
    s.poller.heartbeat()
    await flush()
    s.pending[0]!.resolve(disk)
    await s.poller.whenIdle()
    s.pause()
    const before = s.updates()
    await s.advance(299999)
    assert.ok(s.poller.stateOf('env-0')?.system?.disk)
    await s.advance(1)
    assert.equal(s.poller.stateOf('env-0')?.system, undefined)
    assert.equal(s.updates(), before + 1)
    await s.advance(30000)
    assert.equal(s.updates(), before + 1)
    assert.equal(s.reads.length, 1)
    s.poller.stop()
  })
  test('rebind, disable/re-enable, slot removal and stop fence late answers', async () => {
    const s = simulate()
    s.poller.heartbeat()
    await flush()
    s.envs[0]!.orcadDeployment.sshTargetGeneration = 2
    await s.advance(30000)
    s.pending[0]!.resolve(disk)
    await flush()
    assert.equal(s.reads.length, 0)
    assert.equal(s.pending.at(-1)!.generation, 2)
    s.poller.updateSettings(readSettings({ sshDisk: false }))
    s.poller.updateSettings(readSettings({ sshDisk: true }))
    s.pending[1]!.resolve(disk)
    await flush()
    assert.equal(s.reads.length, 0)
    s.envs.length = 0
    await s.advance(60000)
    s.pending.at(-1)!.resolve(disk)
    await flush()
    assert.equal(s.poller.stateOf('env-0'), null)
    assert.equal(s.reads.length, 0)
    s.poller.stop()
  })
  test('a Full beacon invalidates SSH immediately and feeds only newly collected beacon space', async () => {
    const s = simulate()
    s.poller.heartbeat()
    await flush()
    s.publish()
    s.poller.retry('env-0')
    await flush()
    assert.equal(s.poller.stateOf('env-0')?.tier, 'full')
    assert.equal(s.reads.length, 1)
    s.pending[0]!.resolve(disk)
    await flush()
    assert.equal(s.reads.length, 1)
    for (let i = 1; i < 12; i++) {
      await s.advance(5000)
      s.poller.heartbeat()
      await flush()
    }
    assert.equal(s.pending.length, 1)
    assert.equal(s.reads.length, 1)
    await s.advance(5000)
    s.refreshSpace()
    await s.advance(5000)
    assert.equal(s.reads.length, 2)
    s.poller.stop()
  })
  test('a missing target is rediscovered once the 60-second host-list cooldown expires', async () => {
    const s = simulate()
    s.hostsAvailable(false)
    s.poller.heartbeat()
    await flush()
    assert.equal(s.pending.length, 0)
    s.hostsAvailable(true)
    await s.advance(59999)
    assert.equal(s.hosts(), 1)
    await s.advance(1)
    assert.equal(s.hosts(), 2)
    assert.equal(s.pending.length, 1)
    s.poller.stop()
  })
  test('known non-Linux targets skip SSH, explicit mappings use the configured target alias', async () => {
    const s = simulate(2)
    s.envs[0]!.hostPlatform = 'win32'
    s.poller.updateSettings(readSettings({ sshHostMap: 'id-1=custom' }))
    s.poller.heartbeat()
    await flush()
    assert.deepEqual(
      s.pending.map((p) => p.alias),
      ['custom']
    )
    s.poller.stop()
  })
  test('local cached space samples and threshold recomputation never count toward a second alert', async () => {
    const s = simulate(0)
    s.local(0)
    for (let i = 1; i < 12; i++) {
      await s.advance(5000)
      s.local(i * 5000)
    }
    assert.equal(s.reads.length, 1)
    s.poller.updateSettings(readSettings({ diskCriticalPercent: 100 }))
    assert.equal(s.reads.length, 1)
    await s.advance(5000)
    s.local(0)
    assert.equal(s.reads.length, 2)
    assert.equal(s.reads[1]!.at - s.reads[0]!.at, 60000)
    s.poller.stop()
  })
})

test('SSH cgroup readings drive health, baseline and history with disk hidden, then expire', async () => {
  const s = simulate(1, undefined, 99)
  const memory = { total: 800, used: 80, available: 720, percent: 10 }
  let cpu = { usageNs: 5000000000n, uptimeNs: 10000000000n, cores: 1.5 }
  const state = () => s.poller.stateOf('env-0')!
  const readings = () => s.memoryReads.filter(r => r.id === 'env-0')
  const settle = async () => { await s.poller.whenIdle(); await flush() }
  s.poller.updateSettings(readSettings({ showDisk: false }))
  s.poller.heartbeat()
  await flush()
  assert.equal(readings().length, 0, 'await the first probe before alerting on host diagnostics')
  s.pending[0]!.resolve(disk, { memory, cpu })
  await settle()
  assert.deepEqual([state().memory?.used, state().health.memory, state().host.cores, state().cpu.source, state().cpu.percent],
    [80, 'ok', 1.5, 'sampler', null])
  assert.deepEqual([state().system, s.history().at(-1)?.mem, s.history().at(-1)?.cpu, readings().length], [undefined, 10, null, 1])
  await s.advance(3000)
  assert.equal(s.pending.length, 2)
  cpu = { ...cpu, usageNs: cpu.usageNs + 2250000000n, uptimeNs: cpu.uptimeNs + 3000000000n }
  s.pending[1]!.resolve(disk, { memory, cpu })
  await settle()
  assert.equal(state().cpu.percent, 50)
  assert.equal(s.history().at(-1)?.cpu, 50)
  await s.advance(5000)
  assert.equal(s.pending.length, 2, 'back to regular cadence after the second sample')
  assert.deepEqual(readings().map(r => [r.level, r.memory?.percent]), [['ok', 10], ['ok', 10]])
  assert.ok(s.history().every(p => p.du === undefined && !p.cpuEst && p.mem === 10))
  assert.equal(s.reads.length, 0)
  s.poller.retry('env-0')
  await flush()
  s.pending.at(-1)!.resolve(null, { memory, cpu: { ...cpu, usageNs: 1n, uptimeNs: cpu.uptimeNs + 1n } })
  await settle()
  assert.equal(state().cpu.percent, null)
  s.pause()
  await s.advance(300000)
  assert.deepEqual([state().host.cores, state().memory?.source, state().cpu.source], [8, 'orca', 'load'])
  s.poller.stop()
})

test('failed and unlimited initial probes release the pending host diagnostic once', async () => {
  for (const result of [disk, null]) {
    const s = simulate(1, undefined, 99)
    s.poller.heartbeat()
    await flush()
    s.pending[0]!.resolve(result)
    await s.poller.whenIdle()
    s.poller.updateSettings(readSettings({}))
    assert.deepEqual(s.memoryReads.filter(r => r.id === 'env-0').map(r => r.level), ['critical'])
    assert.deepEqual([s.poller.stateOf('env-0')?.cpu.source, s.poller.stateOf('env-0')?.host.cores], ['load', 8])
    s.poller.stop()
  }
})
