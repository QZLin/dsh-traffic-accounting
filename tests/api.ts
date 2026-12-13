import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Readable, PassThrough } from 'node:stream'
import { once } from 'node:events'
import { apply } from '../lib/index.js'
import { Ledger } from '../lib/ledger.js'
async function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'traffic-api-')),
    previous = process.env.HOME
  process.env.HOME = directory
  const disposers: any[] = [],
    tools: any[] = []
  let route: any
  const effect = (fn) => {
    disposers.push(fn())
  }
  await apply(
    {
      logger: { info() {}, warn() {} },
      effect,
      webServer: {
        register(r) {
          route = r
          return () => {}
        },
      },
      inject(deps, cb) {
        cb({
          effect,
          tools: {
            register(tool) {
              tools.push(tool)
              return () => {}
            },
          },
        })
      },
    },
    { enableTools: true }
  )
  t.after(async () => {
    for (const dispose of disposers)
      if (typeof dispose === 'function') await dispose()
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
    rmSync(directory, { recursive: true, force: true })
  })
  let token = ''
  async function call(
    action: string,
    method = 'GET',
    body: any = undefined,
    headers: any = {}
  ) {
    const req = Readable.from(
      body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    )
    Object.assign(req, {
      method,
      url: '/traffic-accounting/api/' + action,
      headers: {
        host: 'localhost',
        ...(method !== 'GET'
          ? {
              'content-type': 'application/json',
              'x-traffic-accounting-token': token,
            }
          : {}),
        ...headers,
      },
    })
    const res = new PassThrough() as any
    let code = 0
    const chunks: Buffer[] = []
    res.writeHead = (status, headers) => {
      code = status
      res.headers = headers
    }
    res.on('data', (c) => chunks.push(c))
    const ended = once(res, 'end')
    await route.handler(req, res)
    await ended
    const text = Buffer.concat(chunks).toString()
    const json = res.headers?.['content-type']?.startsWith('application/json')
      ? JSON.parse(text)
      : undefined
    if (json?.token) token = json.token
    return { code, json, text, headers: res.headers }
  }
  await call('state')
  return {
    call,
    tools,
    directory,
    seed() {
      const ledger = new Ledger(
        path.join(directory, '.dsh/storages/traffic-accounting/traffic.sqlite')
      )
      ledger.record({
        time: Date.now(),
        host: 'seed.example',
        route: 'upstream',
        up: 10,
        down: 20,
        req: 1,
      })
      ledger.flush()
      ledger.close()
    },
  }
}
test('API validates ranges, SQL inputs, JSON mutations, token, origin, host and export paths', async (t) => {
  const f = await fixture(t)
  f.seed()
  const report = (await f.call('report')).json
  assert.equal(report.totals.totalBytes, 30)
  assert.equal(report.hosts[0].host, 'seed.example')
  for (const query of [
    'fromMs=1&durationMs=60000',
    'range=today&markId=1',
    'fromMs=-1',
    'durationMs=0',
    'toMs=invalid',
    'resolution=second',
    'sortBy=totalBytes;DROP%20TABLE%20traffic_hosts',
    'limit=0',
    'offset=-1',
    'unknown=1',
    'range=constructor',
    'range=toString',
  ])
    assert.equal((await f.call('report?' + query)).code, 400, query)
  assert.equal(
    (await f.call('hosts?search=%27%20OR%201%3D1')).json.hostCount,
    0
  )
  for (const headers of [
    { 'x-traffic-accounting-token': 'wrong' },
    { origin: 'https://evil.example' },
    { 'sec-fetch-site': 'cross-site' },
    { host: 'evil.example' },
  ])
    assert.equal(
      (await f.call('meters', 'POST', { name: 'x' }, headers)).code,
      403
    )
  assert.equal(
    (
      await f.call(
        'meters',
        'POST',
        { name: 'x' },
        { 'content-type': 'text/plain' }
      )
    ).code,
    415
  )
  assert.equal((await f.call('exports/..%2f..%2fstate/download')).code, 400)
  assert.equal((await f.call('exports/../../state/download')).code, 404)
  assert.equal(
    (await f.call('meters', 'POST', { name: 'x', unknown: true })).code,
    400
  )
  assert.equal(
    (await f.call('meters', 'POST', { name: 'x', description: {} })).code,
    400
  )
})
test('meters, capture, exports, downloads and clear have independent lifecycles; tools remain read-only', async (t) => {
  const f = await fixture(t)
  f.seed()
  const created = await f.call('meters', 'POST', {
    name: 'Anchor',
    startTimeMs: Date.now() - 60000,
  })
  assert.equal(created.code, 200, JSON.stringify(created.json))
  const saved = created.json.meters[0]
  assert.equal(
    (await f.call('report?markId=' + saved.id)).json.totals.totalBytes,
    30
  )
  await f.call('meters', 'POST', { id: saved.id, name: 'Renamed' })
  assert.equal((await f.call('meters')).json.meters[0].name, 'Renamed')
  const marks = await f.tools.find((t) => t.name === 'traffic_meters').execute()
  assert.equal(marks.meters[0].name, 'Renamed')
  for (const name of [
    'traffic_status',
    'traffic_report',
    'traffic_hosts',
    'traffic_history',
  ]) {
    const value = await f.tools.find((t) => t.name === name).execute()
    assert.ok(value)
  }
  assert.equal((await f.call('report')).json.totals.totalBytes, 30)
  assert.equal(
    (
      await f.call(
        'meters/' + saved.id,
        'DELETE',
        {},
        { 'x-traffic-accounting-token': 'wrong' }
      )
    ).code,
    403
  )
  await f.call('meters/' + saved.id, 'DELETE', {})
  assert.equal((await f.call('report')).json.totals.totalBytes, 30)
  assert.equal((await f.call('capture/start', 'POST', {})).code, 200)
  assert.equal((await f.call('capture/start', 'POST', {})).code, 400)
  assert.equal(
    (await f.call('capture/start', 'POST', { unknown: true })).code,
    400
  )
  assert.equal(
    (await f.call('export', 'POST', { kind: 'minutes', range: 'all' })).code,
    200
  )
  const file = (await f.call('exports')).json.exports[0]
  assert.equal(file.totalBytes, 30)
  const download = await f.call('exports/' + file.id + '/download')
  assert.equal(download.code, 200)
  assert.match(download.text, /seed.example/)
  assert.equal((await f.call('reset', 'POST', {})).code, 200)
  const state = (await f.call('state')).json
  assert.equal(state.stats.totals.req, 0)
  assert.ok(state.capture.active)
  assert.equal(state.capture.exports.length, 1)
  assert.equal((await f.call('capture/stop', 'POST', {})).code, 200)
  assert.equal((await f.call('capture/status')).json.active, null)
  assert.equal((await f.call('report')).json.hostCount, 0)
  assert.equal((await f.call('exports/' + file.id, 'DELETE', {})).code, 200)
  assert.equal((await f.call('exports/' + file.id + '/download')).code, 400)
})
