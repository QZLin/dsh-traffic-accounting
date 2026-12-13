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
import { createStatisticsStore } from '../lib/statistics.js'

function fixture(t, intervalMs = 5_000) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clash-statistics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'stats.json')
  let time = 1_000_000
  const logs = []
  const make = () => {
    const recorder = createRecorder(() => time)
    const fallback = { count: 0, lastAt: 0, lastHost: '' }
    const blocked = { count: 0, lastAt: 0, lastHost: '' }
    const store = createStatisticsStore({ file, recorder, fallback, blocked, warn: line => logs.push(line), intervalMs })
    t.after(() => store.close())
    return { recorder, fallback, blocked, store }
  }
  return { file, make, logs, advance: ms => { time += ms } }
}

test('round trip retains every host and aggregate, but never restores live sockets', t => {
  const f = fixture(t)
  const first = f.make()
  for (let i = 0; i < HOST_LIMIT; i += 1) {
    first.recorder.request(`host-${i}.example`, 'upstream', 'global')
    first.recorder.traffic(`host-${i}.example`, 'upstream', 'global', 10, i + 1)
  }
  first.recorder.connection(1)
  first.recorder.connection(-1)
  first.recorder.connection(1)
  first.fallback.count = 2
  first.fallback.lastAt = 1_000_000
  first.fallback.lastHost = 'fallback.example'
  first.blocked.count = 3
  first.store.flush()
  const saved = JSON.parse(readFileSync(f.file, 'utf8'))
  assert.equal(saved.stats.hosts.length, HOST_LIMIT)
  assert.deepEqual(saved.stats.connections, { total: 2 })
  const second = f.make()
  const before = first.recorder.snapshot({ top: HOST_LIMIT })
  const after = second.recorder.snapshot({ top: HOST_LIMIT })
  for (const key of ['startedAt', 'totals', 'byMode', 'byRoute', 'hosts', 'buckets']) {
    assert.deepEqual(after[key], before[key], key)
  }
  assert.deepEqual(after.connections, { total: 2, live: 0 })
  assert.deepEqual(second.fallback, first.fallback)
  assert.deepEqual(second.blocked, first.blocked)
  second.recorder.request('new.example', 'direct', 'direct')
  assert.equal(second.recorder.snapshot().totals.req, HOST_LIMIT + 1)
  assert.equal(second.recorder.snapshot({ top: HOST_LIMIT }).hosts.length, HOST_LIMIT)
})

test('old chart history expires and idle reads report zero rates', t => {
  const f = fixture(t)
  const first = f.make()
  first.recorder.traffic('example.com', 'direct', 'direct', 50, 100)
  f.advance(1_000)
  first.recorder.snapshot()
  assert.equal(first.recorder.snapshot().rate.down, 100)
  first.store.flush()
  f.advance((BUCKET_LIMIT + 10) * 1_000)
  const resumed = f.make().recorder.snapshot()
  assert.deepEqual(resumed.rate, { up: 0, down: 0 })
  assert.equal(resumed.buckets.length, 1)
  assert.equal(resumed.totals.down, 100)
  const idle = first.recorder.snapshot({ history: BUCKET_LIMIT })
  assert.deepEqual(idle.rate, { up: 0, down: 0 })
  assert.equal(idle.buckets.length, BUCKET_LIMIT)
  for (let i = 1; i < idle.buckets.length; i += 1) {
    assert.equal(idle.buckets[i].t, idle.buckets[i - 1].t + 1)
  }
})

test('reset is durable and begins a new window while existing sockets can still close', t => {
  const f = fixture(t)
  const first = f.make()
  first.recorder.request('example.com', 'direct', 'direct')
  first.recorder.connection(1)
  first.store.flush()
  f.advance(10_000)
  first.recorder.reset()
  first.store.flush(true)
  first.recorder.connection(-1)
  assert.deepEqual(first.recorder.snapshot().connections, { total: 0, live: 0 })
  const resumed = f.make().recorder.snapshot()
  assert.deepEqual(resumed.totals, { up: 0, down: 0, req: 0 })
  assert.deepEqual(resumed.hosts, [])
  assert.equal(resumed.startedAt, 1_010_000)
})

test('malformed or unsupported files are ignored without partial restoration', t => {
  const f = fixture(t)
  const first = f.make()
  first.recorder.request('example.com', 'direct', 'direct')
  first.store.flush()
  const valid = JSON.parse(readFileSync(f.file, 'utf8'))
  for (const content of ['{broken', JSON.stringify({ ...valid, version: 99 }),
    JSON.stringify({ ...valid, stats: { ...valid.stats, hosts: [null] } }),
    JSON.stringify({ ...valid, stats: { ...valid.stats, totals: { up: -1, down: 0, req: 1 } } })]) {
    writeFileSync(f.file, content)
    const resumed = f.make()
    assert.equal(resumed.recorder.snapshot().totals.req, 0)
    assert.equal(resumed.fallback.count, 0)
  }
  assert.equal(f.logs.length, 4)
})

test('periodic saves write changed counters and failed writes can retry', async t => {
  const f = fixture(t, 10)
  const first = f.make()
  first.store.start()
  first.recorder.request('example.com', 'direct', 'direct')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).stats.totals.req, 1)
  first.store.close()
  rmSync(f.file)
  mkdirSync(f.file)
  first.recorder.request('example.com', 'direct', 'direct')
  first.store.flush()
  assert.match(f.logs.at(-1), /cannot persist statistics/)
  assert.equal(existsSync(`${f.file}.${process.pid}.tmp`), false)
  rmSync(f.file, { recursive: true })
  first.store.flush()
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).stats.totals.req, 2)
})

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
  const before = await first.call()
  assert.equal(before.stats.totals.req, 2)
  assert.equal(before.stats.connections.live, 1)
  assert.ok(before.stats.totals.down > 0)
  await first.close()
  const second = await mount()
  const resumed = await second.call()
  assert.notEqual(resumed.token, initial.token, 'panel token rotates on restart')
  assert.deepEqual(resumed.stats.totals, before.stats.totals)
  assert.deepEqual(resumed.stats.connections, { total: 2, live: 0 })
  await second.call('reset', resumed.token)
  const file = path.join(dir, '.dsh', 'storages', 'traffic-accounting', 'stats.json')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).stats.totals.req, 0)
  await second.close()
  const third = await mount()
  assert.equal((await third.call()).stats.totals.req, 0)
  await third.close()
})


test('fallback and blocked updates alone flush periodically and on close', async t => {
  const f = fixture(t, 10)
  const first = f.make()
  first.store.start()
  first.fallback.count = 1
  first.fallback.lastHost = 'fallback.example'
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).fallback.count, 1)
  first.blocked.count = 2
  first.blocked.lastAt = 123
  first.store.close()
  const second = f.make()
  assert.equal(second.blocked.count, 2)
  assert.equal(second.blocked.lastAt, 123)
  assert.equal(second.recorder.snapshot().totals.req, 0)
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

test('legacy mode configuration migrates without resetting cumulative statistics', async t => {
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
      assert.deepEqual(view.stats.totals, { up: 123, down: 456, req: 1 })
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
      assert.deepEqual(registered, config.enableTools === true ? ['traffic_status', 'traffic_report', 'traffic_hosts', 'traffic_history'] : [])
    } finally { for (const dispose of disposers) if (typeof dispose === 'function') await dispose() }
  }
  await assert.rejects(apply({}, { enableTools: 'true' } as any), /enableTools must be boolean/)
})
