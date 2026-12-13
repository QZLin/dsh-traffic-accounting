import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import test from 'node:test'
import {mkdtempSync,rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../lib/ledger.js'
import {queryLedger} from '../lib/queries.js'
import { createProxyServer, createRecorder } from '../lib/proxy.js'
import { TEST_CERT, TEST_KEY } from './tls-fixture.js'

const listen = (server: net.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
const close = (server) => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })

function persistentRecorder(t) {
  const directory=mkdtempSync(path.join(os.tmpdir(),'traffic-accounting-integration-'))
  const ledger=new Ledger(path.join(directory,'traffic.sqlite'))
  const recorder=createRecorder(undefined,event=>ledger.record(event))
  const liveSnapshot=recorder.snapshot.bind(recorder)
  recorder.snapshot=(options={})=>{
    const live=liveSnapshot(options);ledger.flush()
    const report=queryLedger(ledger)
    assert.deepEqual({up:report.totals!.uploadBytes,down:report.totals!.downloadBytes,req:report.totals!.transactions},live.totals,'SQLite persists the same observed stream measurements')
    for(const host of live.hosts)assert.ok(report.hosts.some(row=>row.host===host.host),'SQLite preserves actual destination identity')
    return live
  }
  t.after(()=>{recorder.snapshot();ledger.close();rmSync(directory,{recursive:true,force:true})})
  return recorder
}

for (const protocol of ['direct', 'upstream', 'https']) {
  test(`HTTP body byte direction and host/route attribution: ${protocol}`, async t => {
    const route = protocol === 'direct' ? 'direct' : 'upstream'
    const origin = http.createServer((req, res) => { req.resume(); req.on('end', () => res.end('download')) })
    const port = await listen(origin); t.after(() => close(origin))
    const recorder = persistentRecorder(t)
    // A real HTTP upstream forwards the request to the destination.
    const handler = (req, res) => {
      const url = new URL(req.url)
      const outbound = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: req.method, headers: req.headers }, answer => answer.pipe(res))
      outbound.on('error', () => res.destroy()); req.pipe(outbound)
    }
    const upstream = protocol === 'https' ? https.createServer({ key: TEST_KEY, cert: TEST_CERT }, handler) : http.createServer(handler)
    const upstreamPort = await listen(upstream); t.after(() => close(upstream))
    const { parseUpstream } = await import('../lib/upstream.js')
    const proxy = createProxyServer({ recorder, route: () => route, mode: () => 'global', upstream: () => parseUpstream(`${protocol === 'https' ? 'https' : 'http'}://127.0.0.1:${upstreamPort}?insecure=1`) })
    const proxyPort = await listen(proxy); t.after(() => close(proxy))
    await new Promise<void>((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: proxyPort, method: 'POST', path: `http://127.0.0.1:${port}/`, headers: { 'content-length': 6 }, agent: false }, res => {
        res.resume(); res.on('end', resolve)
      })
      request.on('error', reject); request.end('upload')
    })
    const stats = recorder.snapshot()
    assert.deepEqual(stats.totals, { up: 6, down: 8, req: 1 })
    assert.deepEqual(stats.byRoute[route], stats.totals)
    assert.deepEqual(stats.byMode.global, stats.totals)
    assert.equal(stats.hosts[0].host, '127.0.0.1')
    assert.equal(stats.hosts[0].route, route)
  })
}

test('multiple HTTPS requests over one encrypted CONNECT count one tunnel', async t => {
  let hits = 0
  const origin = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => { hits += 1; res.end('encrypted download') })
  const port = await listen(origin); t.after(() => close(origin))
  const recorder = persistentRecorder(t)
  const proxy = createProxyServer({ recorder, route: () => 'direct', mode: () => 'direct' })
  const proxyPort = await listen(proxy); t.after(() => close(proxy))
  const socket = net.connect({ host: '127.0.0.1', port: proxyPort })
  t.after(() => socket.destroy())
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  const established = new Promise<void>((resolve, reject) => {
    let header = ''
    const receive = chunk => { header += chunk.toString(); if (header.includes('\r\n\r\n')) { socket.removeListener('data', receive); assert.match(header, /^HTTP\/1.1 200/); resolve() } }
    socket.on('data', receive); socket.once('error', reject)
  })
  socket.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)
  await established
  const encrypted = tls.connect({ socket, rejectUnauthorized: false })
  t.after(() => encrypted.destroy())
  await new Promise<void>((resolve, reject) => { encrypted.once('secureConnect', resolve); encrypted.once('error', reject) })
  const response = () => new Promise<string>((resolve, reject) => {
    let text = ''
    const receive = chunk => {
      text += chunk.toString()
      const end = text.indexOf('\r\n\r\n')
      if (end < 0) return
      const length = Number(/content-length:\s*(\d+)/i.exec(text.slice(0, end))?.[1])
      if (Buffer.byteLength(text.slice(end + 4)) < length) return
      encrypted.removeListener('data', receive); resolve(text)
    }
    encrypted.on('data', receive); encrypted.once('error', reject)
  })
  for (let i = 0; i < 2; i += 1) {
    const answer = response()
    encrypted.write(`GET /${i} HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n`)
    assert.match(await answer, /encrypted download/)
  }
  assert.equal(hits, 2)
  const stats = recorder.snapshot()
  assert.equal(stats.totals.req, 1)
  assert.equal(stats.connections.total, 1)
  assert.ok(stats.totals.up > 0)
  assert.ok(stats.totals.down > 36)
  encrypted.destroy()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(recorder.snapshot().connections.live, 0)
})

test('interrupted download retains observed bytes and closes the transaction', async t => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': 100_000 })
    res.write(Buffer.alloc(512))
    const timer = setTimeout(() => res.end(Buffer.alloc(99_488)), 500)
    res.on('close', () => clearTimeout(timer))
  })
  const port = await listen(origin); t.after(() => close(origin))
  const recorder = persistentRecorder(t)
  const proxy = createProxyServer({ recorder, route: () => 'direct', mode: () => 'direct' })
  const proxyPort = await listen(proxy); t.after(() => close(proxy))
  await new Promise<void>((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: proxyPort, path: `http://127.0.0.1:${port}/`, agent: false }, res => {
      res.once('data', () => { res.destroy(); resolve() })
    })
    request.on('error', reject)
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  const stats = recorder.snapshot()
  assert.equal(stats.totals.down, 512)
  assert.equal(stats.totals.req, 1)
  assert.equal(stats.connections.live, 0)
})

test('blocked transfers record a transaction without delivered bytes', async t => {
  const recorder = persistentRecorder(t)
  const proxy = createProxyServer({ recorder, route: () => 'blocked', mode: () => 'global' })
  const port = await listen(proxy); t.after(() => close(proxy))
  const status = await new Promise<number>((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: 'http://gateway.example/', agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    request.on('error', reject)
  })
  assert.equal(status, 502)
  assert.deepEqual(recorder.snapshot().totals, { up: 0, down: 0, req: 1 })
  assert.equal(recorder.snapshot().hosts[0].route, 'blocked')
})
