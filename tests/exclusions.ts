import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStatisticsStore } from '../lib/statistics.js'
import { spawn } from 'node:child_process'
import { normalizeRules, isExcluded, DEFAULT_EXCLUSIONS } from '../lib/exclusions.js'
import { createRecorder, createProxyServer } from '../lib/proxy.js'
import { parseUpstream } from '../lib/upstream.js'
import { TEST_CERT, TEST_KEY } from './tls-fixture.js'
const listen = (server: net.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
const close = async server => { await server.destroyProxyConnections?.(); server.closeAllConnections?.(); await new Promise<void>(resolve => server.close(() => resolve())) }

test('precise hostname and normalized IPv4/IPv6 exclusions', () => {
  for (const [rule, yes, no] of [
    ['Example.COM', 'EXAMPLE.com', 'a.example.com'], ['*.example.com', 'a.EXAMPLE.com', 'example.com'],
    ['192.168.1.10', '192.168.1.10', '192.168.1.11'], ['192.168.1.1/16', '192.168.255.1', '192.169.0.1'],
    ['2001:db8::1', '2001:0DB8:0:0:0:0:0:1', '2001:db8::2'], ['2001:db8::1/32', '2001:db8:abcd::1', '2001:db9::1'],
  ]) { const rules = normalizeRules([rule]); assert.ok(isExcluded(yes, rules)); assert.ok(!isExcluded(no, rules)) }
  assert.deepEqual(normalizeRules(['EXAMPLE.com', 'example.com.', '192.168.1.1/16', '192.168.0.0/16', '2001:0db8::1', '2001:db8::1']), ['example.com', '192.168.0.0/16', '2001:db8::1'])
  for (const rule of ['', '*', '.example.com', 'a*b.com', '/regex/', '192.168.0.1/33', '2001:db8::/129', '10.0.0.999', 'http://example.com', 'foo:80']) assert.throws(() => normalizeRules([rule]))
  assert.throws(() => normalizeRules('example.com'))
  assert.ok(isExcluded('127.0.0.2', normalizeRules(DEFAULT_EXCLUSIONS)))
  assert.ok(!isExcluded('127.0.0.1', []), 'defaults may be removed')
  assert.ok(!isExcluded('private.example', ['10.0.0.0/8']), 'no DNS lookup for CIDR matching')
})

test('HTTP, HTTPS CONNECT and curl bypass both upstream and real recorder', async t => {
  const origin = http.createServer((req, res) => { req.resume(); res.end('direct') })
  const originPort = await listen(origin); t.after(() => close(origin))
  const secure = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => res.end('secure-direct'))
  const securePort = await listen(secure); t.after(() => close(secure))
  let upstreamHits = 0, recordings = 0
  const upstream = http.createServer((req, res) => { upstreamHits++; res.end('upstream') })
  upstream.on('connect', (req, socket) => { upstreamHits++; socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') })
  const upstreamPort = await listen(upstream); t.after(() => close(upstream))
  const recorder = createRecorder()
  const directory = mkdtempSync(path.join(os.tmpdir(), 'excluded-stats-'))
  const file = path.join(directory, 'stats.json')
  const store = createStatisticsStore({ file, recorder, fallback: { count: 0, lastAt: 0, lastHost: '' }, blocked: { count: 0, lastAt: 0, lastHost: '' }, warn: message => { throw new Error(message) } })
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const counted = new Proxy(recorder, { get(target, key) { const value = target[key]; return ['request', 'traffic', 'connection'].includes(String(key)) ? (...args) => { recordings++; return value(...args) } : value } })
  let enabled = true, rules = normalizeRules(['127.0.0.0/8'])
  const proxy = createProxyServer({ recorder: counted, route: host => !enabled || isExcluded(host, rules) ? 'bypass' : 'upstream', upstream: () => parseUpstream(`http://127.0.0.1:${upstreamPort}`) })
  const port = await listen(proxy); t.after(() => close(proxy))
  const request = path => new Promise<string>((resolve, reject) => { http.get({ host: '127.0.0.1', port, path, agent: false }, res => { let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve(body)) }).on('error', reject) })
  assert.equal(await request(`http://127.0.0.1:${originPort}/`), 'direct')
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: `127.0.0.1:${securePort}` })
    req.on('connect', (response, socket) => {
      assert.equal(response.statusCode, 200)
      const encrypted = tls.connect({ socket, rejectUnauthorized: false }, () => encrypted.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'))
      let body = ''; encrypted.on('data', chunk => body += chunk); encrypted.on('end', () => { assert.match(body, /secure-direct/); resolve() }); encrypted.on('error', reject)
    }); req.on('error', reject); req.end()
  })
  const result = await new Promise<string>((resolve, reject) => {
    const child = spawn('curl', ['--silent', '--show-error', '--max-time', '5', `http://127.0.0.1:${originPort}/`], { env: { ...process.env, http_proxy: `http://127.0.0.1:${port}`, HTTP_PROXY: `http://127.0.0.1:${port}`, no_proxy: '', NO_PROXY: '' } })
    let body = ''; child.stdout.on('data', chunk => body += chunk); child.on('error', reject); child.on('exit', code => code === 0 ? resolve(body) : reject(new Error(`curl exit ${code}`)))
  })
  assert.equal(result, 'direct')
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major >= 24 || major === 22 && minor >= 21) {
    const body = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', `fetch('http://127.0.0.1:${originPort}/').then(r => r.text()).then(console.log)`], { env: { ...process.env, HTTP_PROXY: `http://127.0.0.1:${port}`, HTTPS_PROXY: `http://127.0.0.1:${port}`, http_proxy: `http://127.0.0.1:${port}`, https_proxy: `http://127.0.0.1:${port}`, no_proxy: '', NO_PROXY: '', NODE_USE_ENV_PROXY: '1' } })
      let output = ''; child.stdout.on('data', chunk => output += chunk); child.on('error', reject); child.on('exit', code => code === 0 ? resolve(output.trim()) : reject(new Error(`Node child exit ${code}`)))
    })
    assert.equal(body, 'direct')
  }
  assert.equal(recordings, 0, 'the real recorder is never invoked, including connection counters')
  assert.equal(upstreamHits, 0)
  const empty = recorder.snapshot()
  assert.deepEqual(empty.totals, { up: 0, down: 0, req: 0 }); assert.equal(empty.connections.total, 0); assert.deepEqual(empty.hosts, []); assert.equal(empty.history.day.length, 0)
  store.flush(true)
  const persisted = JSON.parse(readFileSync(file, 'utf8')).stats
  assert.deepEqual(persisted.totals, empty.totals); assert.equal(persisted.connections.total, 0)
  assert.deepEqual(persisted.hosts, []); assert.deepEqual(persisted.history.hosts, []); assert.deepEqual(persisted.history.day, [])
  rules = []
  assert.equal(await request(`http://127.0.0.1:${originPort}/`), 'upstream')
  assert.equal(upstreamHits, 1); assert.ok(recordings > 0); assert.equal(recorder.snapshot().totals.req, 1)
  enabled = false
  const before = recorder.revision
  assert.equal(await request(`http://127.0.0.1:${originPort}/`), 'direct'); assert.equal(recorder.revision, before)
})
