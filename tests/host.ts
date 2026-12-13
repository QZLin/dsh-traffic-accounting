import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { getGlobalDispatcher } from 'undici'
import { apply, inject } from '../lib/index.js'

const previousHome = process.env.HOME
const directory = mkdtempSync(path.join(os.tmpdir(), 'traffic-host-'))
process.env.HOME = directory
const initialDispatcher = getGlobalDispatcher()
const envNames = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY']
const originalEnv = Object.fromEntries(envNames.map(key => [key, process.env[key]]))
const disposers = [], routes = [], tools = []
const listen = (server: net.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
const close = server => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })
let slowResponse: http.ServerResponse
const origin = http.createServer((req, res) => {
  if (req.url === '/slow') { slowResponse = res; res.writeHead(200); res.write('begin-') }
  else res.end('origin')
})
const originPort = await listen(origin)
let hitsA = 0, hitsB = 0
const makeUpstream = (label, hit) => {
  const server = http.createServer((req, res) => { hit(); res.end(label) })
  server.on('connect', (req, socket, head) => {
    hit()
    const connection = net.connect(originPort, '127.0.0.1', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) connection.write(head); socket.pipe(connection); connection.pipe(socket) })
    connection.on('error', () => socket.destroy()); socket.on('error', () => connection.destroy()); socket.on('close', () => connection.destroy())
  })
  return server
}
const upstreamA = makeUpstream('A', () => hitsA++)
const upstreamB = makeUpstream('B', () => hitsB++)
const portA = await listen(upstreamA), portB = await listen(upstreamB)
const ctx = {
  get baseDir() { throw new Error('not injected') },
  logger: { info() {}, warn() {} },
  effect(factory) { const dispose = factory(); disposers.push(dispose); return dispose },
  webServer: { register(definition) { routes.push(definition); return () => {} } },
  inject(dependencies, callback) { assert.deepEqual(dependencies, ['tools']); callback({ effect: ctx.effect, tools: { register(tool) { tools.push(tool); return () => {} } } }) },
}
try {
  await apply(ctx, { enableTools: true })
  assert.deepEqual(inject, ['webServer']); assert.equal(routes.length, 1); assert.equal(routes[0].path, '/traffic-accounting/api')
  assert.deepEqual(tools.map(tool => tool.name), ['traffic_status', 'traffic_report', 'traffic_hosts', 'traffic_history', 'traffic_meters'])
  let token = ''
  const call = async (action = 'state', body?, extra = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    Object.assign(req, { method: body === undefined ? 'GET' : 'POST', url: '/traffic-accounting/api/' + action, headers: { host: 'localhost', ...(body === undefined ? {} : { 'content-type': 'application/json', 'x-traffic-accounting-token': token }), ...extra } })
    let status, payload
    await routes[0].handler(req, { writeHead(code) { status = code }, end(value) { payload = JSON.parse(value) } })
    if (payload.token) token = payload.token
    return { status, payload }
  }
  const initial = (await call()).payload
  assert.equal(initial.proxy.enabled, false); assert.equal(getGlobalDispatcher(), initialDispatcher)
  const through = target => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: initial.proxy.port, path: target, agent: false }, res => { let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve({ status: res.statusCode, body })) }); req.on('error', reject)
  })
  assert.equal((await through(`http://127.0.0.1:${originPort}/`)).body, 'origin')
  assert.equal((await call()).payload.stats.totals.req, 0)
  for (const [action, body, headers, code] of [
    ['config', { proxy: { enabled: true } }, {}, 400],
    ['config', { proxy: { upstream: 'socks4://localhost:10' } }, {}, 400],
    ['config', { exclude: ['*'] }, {}, 400],
    ['config', {}, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, 403],
    ['config', {}, { 'x-traffic-accounting-token': 'wrong' }, 403],
    ['config', {}, { 'content-type': 'text/plain' }, 415],
  ] as any[]) assert.equal((await call(action, body, headers)).status, code)
  assert.equal((await call('state', undefined, { host: 'evil.example' })).status, 403)
  for (const action of ['mode', 'subscription', 'node', 'nodes/probe']) assert.equal((await call(action, {})).status, 404)
  let result = await call('config', { proxy: { enabled: true, upstream: `http://127.0.0.1:${portA}` } })
  assert.equal(result.status, 200); assert.equal(result.payload.proxy.installed, true)
  assert.notEqual(getGlobalDispatcher(), initialDispatcher)
  assert.equal(process.env.NO_PROXY, ''); assert.equal(process.env.no_proxy, '')
  assert.equal((await through(`http://127.0.0.1:${originPort}/`)).body, 'origin')
  assert.equal((await call()).payload.stats.totals.req, 0)
  assert.equal(await (await fetch(`http://127.0.0.1:${originPort}/`)).text(), 'origin')
  assert.equal(hitsA, 0); assert.equal((await call()).payload.stats.totals.req, 0)
  assert.equal((await through('http://included.example/')).body, 'A')
  result = await call('config', { exclude: [] })
  assert.equal(result.status, 200)
  assert.equal(await (await fetch(`http://127.0.0.1:${originPort}/`)).text(), 'origin')
  assert.ok(hitsA > 0, 'removed loopback exclusion affects Node Fetch')
  const slow = await fetch(`http://127.0.0.1:${originPort}/slow`)
  const slowBody = slow.text()
  await call('config', { proxy: { upstream: `http://127.0.0.1:${portB}` } })
  slowResponse.end('end')
  assert.equal(await slowBody, 'begin-end', 'active transfer survives upstream change')
  assert.equal((await through('http://next.example/')).body, 'B')
  await new Promise(resolve=>setTimeout(resolve,1100))
  const report = (await call('report?range=today&sortBy=totalBytes')).payload
  assert.ok(report.totals.totalBytes > 0); assert.ok(report.trends.length > 0)
  assert.equal((await call('report?range=invalid')).status, 400)
  const statusTool = tools.find(tool => tool.name === 'traffic_status')
  const before = readFileSync(path.join(directory, '.dsh/storages/traffic-accounting/state.json'), 'utf8')
  for (const range of ['today', '7d', '30d', 'all']) {
    const value = await tools.find(tool => tool.name === 'traffic_report').execute({ range, groupBy: 'host', limit: 20 })
    assert.equal(value.range, range); assert.ok(value.totals.totalBytes > 0)
  }
  assert.equal((await tools.find(tool => tool.name === 'traffic_hosts').execute({ host: 'included.example' })).hosts.length, 1)
  await assert.rejects(() => statusTool.execute({ enabled: false }), /no arguments/)
  await assert.rejects(() => tools.find(tool => tool.name === 'traffic_report').execute({ range: 'bad' }), /Invalid range/)
  assert.equal(readFileSync(path.join(directory, '.dsh/storages/traffic-accounting/state.json'), 'utf8'), before)
  await call('config', { proxy: { upstream: 'socks5://alice:secret@127.0.0.1:9' } })
  const masked = (await call()).payload.proxy.upstream
  assert.ok(!masked.includes('alice') && !masked.includes('secret'))
  await call('config', { proxy: { upstream: masked } })
  assert.ok(readFileSync(path.join(directory, '.dsh/storages/traffic-accounting/state.json'), 'utf8').includes('secret'))
  const failure = await through(`http://127.0.0.1:${originPort}/`)
  assert.equal(failure.status, 502, 'unreachable included destinations never fall back to direct')
  const active = await fetch(`http://127.0.0.1:${originPort}/`).catch(() => null)
  assert.equal(active, null)
  await call('config', { proxy: { enabled: false } })
  assert.equal(getGlobalDispatcher(), initialDispatcher)
  assert.deepEqual(Object.fromEntries(envNames.map(key => [key, process.env[key]])), originalEnv)
  const totals = (await call()).payload.stats.totals
  assert.equal(await (await fetch(`http://127.0.0.1:${originPort}/`)).text(), 'origin')
  assert.deepEqual((await call()).payload.stats.totals, totals)
  const reset = (await call('reset', {})).payload
  assert.equal(reset.stats.totals.req, 0); assert.equal(reset.stats.history.day.length, 0)
  console.log('host: settings, dispatcher restoration, exclusion, active transfers, security, tools and reset passed')
} finally {
  for (const dispose of disposers) if (typeof dispose === 'function') await dispose()
  await Promise.all([origin, upstreamA, upstreamB].map(close))
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
  rmSync(directory, { recursive: true, force: true })
}
