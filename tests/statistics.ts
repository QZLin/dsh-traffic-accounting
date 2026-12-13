/** Run: node --test tests/statistics.ts (temporary storage, no DSH profile required). */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { BUCKET_LIMIT, HOST_LIMIT, createRecorder } from '../lib/proxy.js'
import { Ledger } from '../lib/ledger.js'

test('plugin unload, restart, API reset and second restart preserve the expected report', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clash-statistics-host-'))
  const previousHome = process.env.HOME
  process.env.HOME = dir
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  })
  const mount = async () => {
    let route
    const disposers = []
    const ctx = {
      logger: { info() {}, warn() {} },
      effect(factory) { disposers.push(factory()) },
      webServer: { register(value) { route = value; return () => {} } },
    }
    await apply(ctx, { proxy: { enabled: true, upstream: `http://127.0.0.1:${(origin.address() as net.AddressInfo).port}` }, exclude: [] })
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      for (const dispose of disposers) if (typeof dispose === 'function') await dispose()
    }
    t.after(close)
    return {
      close,
      async call(action = 'state', token: string = undefined) {
        let payload
        let status
        const req = Readable.from([])
        Object.assign(req, { method: token ? 'POST' : 'GET', url: `/traffic-accounting/api/${action}`,
          headers: { host: 'localhost', ...(token ? { 'x-traffic-accounting-token': token, 'content-type': 'application/json' } : {}) } })
        await route.handler(req, { writeHead(code) { status = code }, end(text) { payload = JSON.parse(text) } })
        assert.equal(status, 200)
        return payload
      },
    }
  }
  const origin = http.createServer((req, res) => res.end('persisted traffic'))
  origin.on('connect', (req, socket) => {
    const tunnel = net.connect((origin.address() as net.AddressInfo).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); socket.pipe(tunnel); tunnel.pipe(socket)
    })
    socket.on('close', () => tunnel.destroy()); socket.on('error', () => tunnel.destroy())
  })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', () => resolve(undefined)))
  t.after(() => new Promise(resolve => origin.close(resolve)))
  const first = await mount()
  const initial = await first.call()
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: initial.proxy.port, agent: false,
      path: `http://127.0.0.1:${(origin.address() as import("node:net").AddressInfo).port}/` }, res => {
      res.resume()
      res.on('end', resolve)
    })
    req.on('error', reject)
  })
  const activeTunnel = net.connect(initial.proxy.port, '127.0.0.1')
  t.after(() => activeTunnel.destroy())
  await new Promise<void>((resolve, reject) => {
    activeTunnel.once('data', chunk => { assert.match(chunk.toString(), /200 Connection Established/); resolve() })
    activeTunnel.once('error', reject)
    activeTunnel.write(`CONNECT 127.0.0.1:${(origin.address() as import('node:net').AddressInfo).port} HTTP/1.1\r\nHost: localhost\r\n\r\n`)
  })
  await new Promise(resolve => setTimeout(resolve,1100))
  const before = await first.call()
  assert.equal(before.stats.totals.req, 2)
  assert.equal(before.stats.connections.live, 1)
  assert.ok(before.stats.totals.down > 0)
  await first.close()
  const second = await mount()
  const resumed = await second.call()
  assert.notEqual(resumed.token, initial.token, 'panel token rotates on restart')
  assert.deepEqual(resumed.stats.totals, before.stats.totals)
  assert.equal(resumed.stats.connections.live, 0)
  await second.call('reset', resumed.token)
  const file = path.join(dir, '.dsh', 'storages', 'traffic-accounting', 'traffic.sqlite')
  const db = new Ledger(file); assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM traffic_minute_buckets').get()!.n,0); db.close()
  await second.close()
  const third = await mount()
  assert.equal((await third.call()).stats.totals.req, 0)
  await third.close()
})


test('trusted host migration precedence and API/token remain protected', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'traffic-accounting-auth-'))
  const previous = { HOME: process.env.HOME, TRAFFIC_ACCOUNTING_TRUSTED_HOSTS: process.env.TRAFFIC_ACCOUNTING_TRUSTED_HOSTS, CLASH_VERGE_TRUSTED_HOSTS: process.env.CLASH_VERGE_TRUSTED_HOSTS }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (const [modern, legacy, accepted] of [[undefined, 'legacy.example', 'legacy.example'], ['', 'legacy.example', 'localhost'], ['modern.example', 'legacy.example', 'modern.example']]) {
    process.env.HOME = root
    if (modern === undefined) delete process.env.TRAFFIC_ACCOUNTING_TRUSTED_HOSTS
    else process.env.TRAFFIC_ACCOUNTING_TRUSTED_HOSTS = modern
    process.env.CLASH_VERGE_TRUSTED_HOSTS = legacy
    const routes = [], disposers = []
    const ctx = { logger: { info() {}, warn() {} }, effect(factory) { disposers.push(factory()) }, webServer: { register(value) { routes.push(value); return () => {} } } }
    await apply(ctx)
    try {
      await assert.rejects(apply(ctx), /storage is locked/)
      assert.equal(routes.length, 1)
      const call = async (host, mutationToken: string = undefined, site = 'same-origin') => {
        let status, payload
        const req = Readable.from(mutationToken ? [Buffer.from('{}')] : [])
        Object.assign(req, { method: mutationToken ? 'POST' : 'GET', url: `/traffic-accounting/api/${mutationToken ? 'reset' : 'state'}`,
          headers: { host, 'sec-fetch-site': site, ...(mutationToken ? { 'content-type': 'application/json', 'x-traffic-accounting-token': mutationToken } : {}) } })
        await routes[0].handler(req, { writeHead(value) { status = value }, end(text) { payload = JSON.parse(text) } })
        return { status, payload }
      }
      const state = await call(accepted)
      assert.equal(state.status, 200)
      assert.equal((await call(accepted, state.payload.token)).status, 200)
      assert.equal((await call(accepted, 'stale')).status, 403)
      assert.equal((await call(accepted, state.payload.token, 'cross-site')).status, 403)
      if (modern !== undefined) assert.equal((await call('legacy.example')).status, 403)
      assert.equal((await call('untrusted.example')).status, 403)
    } finally {
      for (const dispose of disposers) if (typeof dispose === 'function') await dispose()
    }
  }
})

test('legacy configuration is preserved while JSON statistics remain untouched', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'traffic-config-migration-'))
  const previousHome = process.env.HOME
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; rmSync(root, { recursive: true, force: true }) })
  for (const mode of ['off', 'direct', 'external', 'global']) {
    process.env.HOME = path.join(root, mode)
    const directory = path.join(process.env.HOME, '.dsh/storages/traffic-accounting')
    mkdirSync(directory, { recursive: true })
    writeFileSync(path.join(directory, 'state.json'), JSON.stringify({ mode, upstream: 'http://127.0.0.1:9', nodes: [{ id: 'old', url: 'http://127.0.0.1:9' }], selected: 'old', subscription: { url: 'http://old.example' } }))
    const recorder = createRecorder()
    recorder.request('legacy.example', 'upstream', mode); recorder.traffic('legacy.example', 'upstream', mode, 123, 456)
    const { history, session, sessionStartedAt, now, rate, ...stats } = recorder.snapshot()
    stats.connections.live = 0
    writeFileSync(path.join(directory, 'stats.json'), JSON.stringify({ version: 1, stats, fallback: { count: 0, lastAt: 0, lastHost: '' }, blocked: { count: 0, lastAt: 0, lastHost: '' } }))
    let route
    const disposers = []
    await apply({ logger: { info() {}, warn() {} }, effect(factory) { disposers.push(factory()) }, webServer: { register(value) { route = value; return () => {} } } })
    try {
      const req = Readable.from([])
      Object.assign(req, { method: 'GET', url: '/traffic-accounting/api/state', headers: { host: 'localhost' } })
      let view
      await route.handler(req, { writeHead(code) { assert.equal(code, 200) }, end(text) { view = JSON.parse(text) } })
      assert.equal(view.proxy.enabled, ['external', 'global'].includes(mode))
      assert.deepEqual(view.stats.totals, { up: 0, down: 0, req: 0 })
      assert.equal(JSON.parse(readFileSync(path.join(directory,'stats.json'),'utf8')).stats.totals.up,123)
      assert.equal(view.stats.history.day.length, 0, 'legacy totals have no invented history')
      const state = JSON.parse(readFileSync(path.join(directory, 'state.json'), 'utf8'))
      for (const obsolete of ['mode', 'nodes', 'selected', 'subscription']) assert.equal(state[obsolete], undefined)
    } finally { for (const dispose of disposers) if (typeof dispose === 'function') await dispose() }
  }
})

test('read-only tools are opt-in and do not request the service by default', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'traffic-tools-option-'))
  const previousHome = process.env.HOME
  process.env.HOME = root
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; rmSync(root, { recursive: true, force: true }) })
  for (const config of [{}, { enableTools: false }, { enableTools: true }]) {
    const disposers = [], registered = []
    let injections = 0
    const effect = factory => { const dispose = factory(); disposers.push(dispose); return dispose }
    const ctx = {
      logger: { info() {}, warn() {} }, effect,
      webServer: { register() { return () => {} } },
      inject(dependencies, callback) {
        injections++
        assert.deepEqual(dependencies, ['tools'])
        callback({ effect, tools: { register(tool) { registered.push(tool.name); return () => {} } } })
      },
    }
    await apply(ctx, config)
    try {
      assert.equal(injections, config.enableTools === true ? 1 : 0)
      assert.deepEqual(registered, config.enableTools === true ? ['traffic_status', 'traffic_report', 'traffic_hosts', 'traffic_history', 'traffic_meters'] : [])
    } finally { for (const dispose of disposers) if (typeof dispose === 'function') await dispose() }
  }
  await assert.rejects(apply({}, { enableTools: 'true' } as any), /enableTools must be boolean/)
})
