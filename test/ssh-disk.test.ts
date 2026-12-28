import { assert, describe, test } from 'orca/testing'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createSshDiskRunner, exactConfigHost, parseRemoteLinuxDisk, REMOTE_DISK_COMMAND, hostMappings } from '../src/ssh-disk.ts'
import { parseSshTargets, parseEnvironments, parseEnvelope } from '../src/parse.ts'
import { DEFAULT_DISK_HEALTH } from '../src/health.ts'
import { envelope, okResult, timeoutResult } from './helpers.ts'

type Mount = [place: string, fs: string, source: string, device: string, mountOpts?: string, superOpts?: string, available?: number]
const root: Mount = ['/', 'overlay', 'overlay', '0:77']
const workspace: Mount = ['/cloudide/workspace', 'ext4', '/dev/rbd1', '251:1', 'rw', 'rw', 6e9]
function listing(mounts: Mount[], excluded: string[] = [], blocks = false) {
  const mountinfo = mounts.map(([p, fs, src, dev, m, s], i) => [i + 1, 1, dev, '/', p, m ?? 'rw', '-', fs, src, s ?? 'rw'].join(' '))
  const rows = mounts.map(([p, fs, src, , , , free]) =>
    [src, ...(blocks ? [] : [fs]), 269e9, 20e9, free ?? 249e9, '8%', p.replaceAll('\\040', ' ')].join(' ')
  )
  return [
    ...mountinfo,
    '__FLEET_DF__',
    blocks
      ? 'Filesystem 1024-blocks Used Available Capacity Mounted on'
      : 'Filesystem Type 1-blocks Used Available Capacity Mounted on',
    ...rows,
    '__FLEET_NONDIR__',
    ...excluded
  ].join('\n')
}

describe('read-only Linux disk collector', () => {
  test('CloudIDE keeps the overlay and writable workspace despite identical capacities', () => {
    const mounts: Mount[] = [
      root,
      workspace,
      ['/opt/tmp', 'ext4', '/dev/rbd2', '251:2', 'ro'],
      ['/opt/tiger/tools', 'ext4', '/dev/rbd3', '251:3', 'rw', 'ro'],
      ['/shared', 'nfs4', 'server:/share', '0:12'],
      ['/etc/hosts', 'ext4', '/dev/hosts', '8:1'],
      ['/tmp/a.sock', 'ext4', '/dev/test', '8:2'],
      ['/dev/termination-log', 'ext4', '/dev/test', '8:2']
    ]
    const disk = parseRemoteLinuxDisk(listing(mounts, ['/tmp/a.sock']))!
    assert.deepEqual(
      disk.volumes?.map((v) => [v.name, v.usedBytes]),
      [
        ['/', 20e9],
        ['/cloudide/workspace', 263e9]
      ]
    )
    assert.equal(disk.readBytesPerSec, null)
    assert.equal(disk.usedBytes, 20e9)
  })
  test('Devbox df -Pk scales 1K blocks, decodes spaces and excludes bind aliases', () => {
    const mounts: Mount[] = [
      ['/', 'ext4', '/dev/sda1', '8:1'],
      ['/data00', 'ext4', '/dev/sdb', '8:2'],
      ['/longer/alias', 'ext4', '/dev/disk-by-id', '8:2'],
      ['/run/media/my\\040disk', 'xfs', '/dev/sdc', '8:3']
    ]
    const disk = parseRemoteLinuxDisk(listing(mounts, [], true))!
    assert.deepEqual(
      disk.volumes?.map((v) => v.name),
      ['/', '/data00', '/run/media/my disk']
    )
    assert.equal(disk.totalBytes, 269e9 * 1024)
  })
  test('only local filesystems, sanitized names and safe arithmetic cross the boundary', () => {
    const mounts: Mount[] = [
      root,
      ...['nfs', 'cifs', 'smb3', 'fuse.sshfs', 'tmpfs', 'devtmpfs', 'squashfs', 'overlay'].map(
        (f, i): Mount => ['/v' + i, f, '/dev/sd' + i, '8:' + i]
      ),
      ['/' + 'x'.repeat(25) + '\u202e' + 'y'.repeat(30), 'ext4', '/dev/test', '8:44']
    ]
    const names = parseRemoteLinuxDisk(listing(mounts))!.volumes!.map((v) => v.name)
    assert.equal(names.length, 2)
    assert.equal(names[1]!.length, 40)
    assert.ok(names[1]!.includes('�'))
    for (const bad of ['9007199254740992', 'NaN', '-1', '0'])
      assert.equal(parseRemoteLinuxDisk(listing([root]).replace('269000000000', bad)), null)
    assert.equal(parseRemoteLinuxDisk(listing([root]).replace('249000000000', '270000000000')), null)
    assert.equal(parseRemoteLinuxDisk(listing([root]).replace('__FLEET_NONDIR__', '')), null)
    assert.equal(parseRemoteLinuxDisk(listing([root]) + 'x'.repeat(131072)), null)
  })
  test('the eighth-volume cap keeps root and the worst volume even when it appears last', () => {
    const other = Array.from({ length: 12 }, (_, i): Mount => ['/disk' + i, 'xfs', '/dev/test' + i, '8:' + i])
    const volumes = parseRemoteLinuxDisk(listing([root, ...other, workspace]))!.volumes!
    assert.equal(volumes.length, 8)
    assert.deepEqual(
      volumes.slice(0, 2).map((v) => v.name),
      ['/', '/cloudide/workspace']
    )
  })
  test('public Orca IDs, generations and validated aliases only', () => {
    const env = parseEnvironments(
      parseEnvelope(
        envelope({
          environments: [
            { id: 'env', name: 'Different', orcadDeployment: { sshTargetId: 'key', sshTargetGeneration: 4 }, hostPlatform: 'linux' }
          ]
        })
      )
    )[0]!
    assert.deepEqual([env.sshTargetId, env.sshTargetGeneration, env.hostPlatform], ['key', 4, 'linux'])
    const targets = parseSshTargets(
      envelope({
        hosts: [
          { kind: 'ssh', id: 'key', name: 'configured', connected: false },
          ...['-bad', 'host\n', 'a b', 'a/b', 'a;id'].map((name) => ({ kind: 'ssh', id: 'wrong', name })),
          { kind: 'local', name: 'ignore', id: 'this' }
        ]
      })
    )
    assert.deepEqual([...targets.values()], [{ id: 'key', alias: 'configured', connected: false }])
    assert.deepEqual(
      [...hostMappings('Env name=a, target=user@server\nbad=-o')],
      [
        ['Env name', 'a'],
        ['target', 'user@server']
      ]
    )
  })
  test('explicit Host entries and bounded Includes qualify, wildcard defaults do not', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-ssh-'))
    try {
      await mkdir(path.join(dir, 'includes'))
      await writeFile(path.join(dir, 'config'), 'Include includes/*.conf\nHost *\n  ServerAliveInterval 3\n')
      await writeFile(path.join(dir, 'includes', 'example.conf'), 'Include config\nHost example\n  User fleet\n')
      assert.equal(await exactConfigHost('example', dir), true)
      assert.equal(await exactConfigHost('unknown', dir), false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  test('Host pattern lists require a specific positive match and honor every matching negation', async () => {
    const cases: [string, string[], string[]][] = [
      ['*.internal', ['one.internal', 'ONE.INTERNAL'], ['oneXinternal', 'external']],
      ['*', [], ['anything']],
      ['* !blocked', [], ['allowed', 'blocked']],
      ['***', [], ['anything']],
      ['*.internal !bad.internal', ['ok.internal'], ['bad.internal']],
      ['!b?d.internal *.internal', ['book.internal'], ['bed.internal']],
      ['a b', ['a', 'b'], ['ab']],
      ['lab-?? *', ['lab-01'], ['lab-1']],
      ['*.internal "other # name" !"bad".internal', ['ok.internal'], ['bad.internal']],
      ["*.internal ''#literal !bad.internal", ['ok.internal'], ['bad.internal']],
      ['*.internal other\\ #literal !bad.internal', ['ok.internal'], ['bad.internal']],
      ["'*.internal' '!bad.internal'", ['ok.internal'], ['bad.internal']],
      ['other=ok.internal', [], ['ok.internal']]
    ]
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-ssh-'))
    try {
      for (const [patterns, accepted, rejected] of cases) {
        await writeFile(path.join(dir, 'config'), 'Host ' + patterns + '\n')
        for (const name of accepted) assert.equal(await exactConfigHost(name, dir), true, patterns + ' / ' + name)
        for (const name of rejected) assert.equal(await exactConfigHost(name, dir), false, patterns + ' / ' + name)
      }
      await writeFile(path.join(dir, 'config'), 'Host * !blocked\n  Include hosts\nHost separate !separate\nHost separate\n')
      await writeFile(path.join(dir, 'hosts'), 'Host allowed blocked\n')
      assert.equal(await exactConfigHost('allowed', dir), true)
      assert.equal(await exactConfigHost('blocked', dir), false)
      assert.equal(await exactConfigHost('separate', dir), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  test('local validation precedes network access, cached per generation; fixed argv and stdout only', async () => {
    const calls: string[][] = []
    const runner = createSshDiskRunner(
      {
        async run(args) {
          calls.push([...args])
          return { ...okResult(args[0] === '-G' ? 'hostname actual.internal\n' : listing([root])), stderr: 'SSH warning' }
        },
        stop() {},
        running: () => 0
      },
      async () => false
    )
    for (const gen of [1, 1, 2]) assert.ok(await runner.read('box', gen, false, DEFAULT_DISK_HEALTH, () => true))
    assert.equal(calls.filter((a) => a[0] === '-G').length, 2)
    assert.deepEqual(calls[1], [
      ...[
        'BatchMode=yes',
        'StrictHostKeyChecking=yes',
        'UpdateHostKeys=no',
        'ConnectTimeout=5',
        'ServerAliveInterval=3',
        'ServerAliveCountMax=1',
        'ClearAllForwardings=yes',
        'ForwardAgent=no',
        'ForwardX11=no'
      ].flatMap((s) => ['-o', s]),
      '-n',
      '--',
      'box',
      REMOTE_DISK_COMMAND
    ])
    assert.ok(Buffer.byteLength(REMOTE_DISK_COMMAND) < 500)
    assert.equal(await runner.read('-o', 1, true, DEFAULT_DISK_HEALTH, () => true), null)
    runner.stop()
    assert.equal(await runner.read('box', 1, true, DEFAULT_DISK_HEALTH, () => true), null)
  })
  test('unverified candidates never connect and an explicit mapping bypasses only discovery', async () => {
    const calls: string[][] = []
    const runner = createSshDiskRunner(
      {
        async run(args) {
          calls.push([...args])
          return okResult(args[0] === '-G' ? 'hostname box\nproxycommand none\n' : listing([root]))
        },
        stop() {},
        running: () => 0
      },
      async () => false
    )
    assert.equal(await runner.read('box', 1, false, DEFAULT_DISK_HEALTH, () => true), null)
    assert.deepEqual(calls, [['-G', '--', 'box']])
    assert.ok(await runner.read('box', 1, true, DEFAULT_DISK_HEALTH, () => true))
  })
  test('timeouts, nonzero exits and missing config evidence suppress retries for exactly 60 seconds', async () => {
    for (const first of [timeoutResult(), { ...okResult('hostname changed'), code: 1 }, okResult('hostname box')]) {
      let now = 100, checks = 0, connections = 0
      const runner = createSshDiskRunner({
        async run(args) {
          if (args[0] === '-G') return ++checks === 1 ? first : okResult('hostname box')
          connections++
          return okResult(listing([root]))
        },
        stop() {},
        running: () => 0
      }, async () => checks >= 2, () => now)
      const read = () => runner.read('box', 1, false, DEFAULT_DISK_HEALTH, () => true)
      assert.equal(await read(), null)
      now += 59_999
      assert.equal(await read(), null)
      assert.deepEqual([checks, connections], [1, 0])
      now++
      assert.ok(await read())
      now += 600_000
      assert.ok(await read())
      assert.deepEqual([checks, connections], [2, 2])
    }
  })
  test('reset forgets only rejections, including a failed check still in flight', async () => {
    const checks: string[] = []
    let finishCheck!: (valid: boolean) => void
    let configured = false
    const runner = createSshDiskRunner({
      async run(args) {
        if (args[0] !== '-G') return okResult(listing([root]))
        checks.push(args[2]!)
        return okResult('hostname ' + args[2])
      },
      stop() {},
      running: () => 0
    }, async (name) => {
      if (name === 'pending' && !configured) return new Promise<boolean>((resolve) => { finishCheck = resolve })
      return name === 'known' || configured
    }, () => 0)
    const read = (alias: string) => runner.read(alias, 1, false, DEFAULT_DISK_HEALTH, () => true)
    assert.ok(await read('known'))
    assert.equal(await read('rejected'), null)
    const late = read('pending')
    await Promise.resolve()
    configured = true
    runner.clearRejectedHosts()
    finishCheck(false)
    assert.equal(await late, null)
    assert.ok(await read('pending'))
    assert.ok(await read('rejected'))
    assert.ok(await read('known'))
    assert.deepEqual(checks, ['known', 'rejected', 'pending', 'pending', 'rejected'])
  })
  test('verified generations stay bounded over the lifetime of the worker', async () => {
    let checks = 0
    const runner = createSshDiskRunner({
      async run(args) {
        if (args[0] === '-G') {
          checks++
          return okResult('hostname configured.internal')
        }
        return okResult(listing([root]))
      },
      stop() {},
      running: () => 0
    })
    const read = (generation: number) => runner.read('box', generation, false, DEFAULT_DISK_HEALTH, () => true)
    for (let generation = 0; generation <= 256; generation++) assert.ok(await read(generation))
    assert.ok(await read(256))
    assert.equal(checks, 257)
    assert.ok(await read(0))
    assert.equal(checks, 258)
  })
})
