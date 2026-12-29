import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { startPreviewServer } from '../tools/preview-server.mjs'

const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/google-chrome', '/usr/bin/chromium',
  path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe')].find(file => file && existsSync(file))

test('overview, detail and high peak label layouts in Chrome', { skip: !chrome && 'Chrome or Chromium required' }, async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'fleet-layout-'))
  const { server, url } = await startPreviewServer(0)
  try {
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--use-mock-keychain', '--password-store=basic',
      '--force-prefers-reduced-motion', '--user-data-dir=' + profile, '--virtual-time-budget=20000',
      '--dump-dom', url + '/test/fixtures/density-layout.html'
    ], { timeout: 60000 })
    const output = stdout.match(/<output>([^<]*)<\/output>/)?.[1]
    assert.equal(output?.split(' · ')[0], '24 overview, 12 detail layouts and 36 high peaks passed', output ?? 'No layout results')
    t.diagnostic(output)
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
})
