import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { acquireWriterLock, atomicWrite, migrateStorage, validateState } from '../lib/storage.js'
import { createStatisticsStore, validateStatistics } from '../lib/statistics.js'
import { createRecorder } from '../lib/proxy.js'

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'traffic-accounting-migration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const old = path.join(root, 'clash-verge'), next = path.join(root, 'traffic-accounting')
  mkdirSync(old); mkdirSync(next)
  const recorder = createRecorder(() => 1_000_000)
  recorder.request('gateway.example', 'upstream', 'global')
  recorder.traffic('gateway.example', 'upstream', 'global', 25, 75)
  recorder.connection(1)
  const { now, rate, connections, ...stats } = recorder.snapshot()
  const snapshot = { version: 1, stats: { ...stats, connections: { total: connections.total } }, fallback: { count: 2, lastAt: 10, lastHost: 'gateway.example' }, blocked: { count: 1, lastAt: 11, lastHost: 'blocked.example' } }
  const logs = []
  return { old, next, snapshot, logs, migrate: () => migrateStorage(next, old, validateStatistics, s => logs.push(s), s => logs.push(s)) }
}

for (const files of [['state.json'], ['stats.json'], ['state.json', 'stats.json']]) {
  test(`independent migration: ${files.join(', ')}`, t => {
    const f = fixture(t)
    for (const file of files) writeFileSync(path.join(f.old, file), JSON.stringify(file === 'stats.json' ? f.snapshot : { mode: 'global', upstream: 'http://user:secret@proxy.example:80' }))
    f.migrate()
    for (const file of files) {
      assert.equal(readFileSync(path.join(f.next, file), 'utf8'), readFileSync(path.join(f.old, file), 'utf8'))
      if (process.platform !== 'win32') assert.equal(statSync(path.join(f.next, file)).mode & 0o777, 0o600)
    }
    if (process.platform !== 'win32') assert.equal(statSync(f.next).mode & 0o777, 0o700)
    assert.ok(f.logs.every(line => !line.includes('secret')))
    const before = files.map(file => readFileSync(path.join(f.next, file), 'utf8'))
    f.migrate()
    assert.deepEqual(files.map(file => readFileSync(path.join(f.next, file), 'utf8')), before)
  })
}

test('valid new snapshots win independently; invalid new statistics recover without aggregation', t => {
  const f = fixture(t)
  writeFileSync(path.join(f.old, 'state.json'), JSON.stringify({ mode: 'global' }))
  writeFileSync(path.join(f.next, 'state.json'), JSON.stringify({ mode: 'direct' }))
  writeFileSync(path.join(f.old, 'stats.json'), JSON.stringify(f.snapshot))
  f.migrate()
  assert.equal(JSON.parse(readFileSync(path.join(f.next, 'state.json'), 'utf8')).mode, 'direct')
  const newer = structuredClone(f.snapshot); newer.stats.totals.down = 200
  writeFileSync(path.join(f.next, 'stats.json'), JSON.stringify(newer))
  f.migrate()
  assert.equal(JSON.parse(readFileSync(path.join(f.next, 'stats.json'), 'utf8')).stats.totals.down, 200)
  for (const broken of ['{broken', JSON.stringify({ ...f.snapshot, version: 2 }), JSON.stringify({ ...f.snapshot, stats: { ...f.snapshot.stats, hosts: [null] } })]) {
    writeFileSync(path.join(f.next, 'stats.json'), broken)
    f.migrate()
    const recorder = createRecorder(() => 1_000_000)
    const store = createStatisticsStore({ file: path.join(f.next, 'stats.json'), recorder, fallback: { count: 0, lastAt: 0, lastHost: '' }, blocked: { count: 0, lastAt: 0, lastHost: '' }, warn: () => {} })
    assert.deepEqual(recorder.snapshot().totals, f.snapshot.stats.totals)
    assert.equal(recorder.snapshot().startedAt, f.snapshot.stats.startedAt)
    store.close()
    f.migrate()
    assert.equal(JSON.parse(readFileSync(path.join(f.next, 'stats.json'), 'utf8')).stats.totals.down, 75)
  }
})

test('migration failure and rejected legacy schema preserve original source', t => {
  const f = fixture(t)
  const source = JSON.stringify(f.snapshot)
  writeFileSync(path.join(f.old, 'stats.json'), source)
  mkdirSync(path.join(f.next, 'stats.json'))
  f.migrate()
  assert.equal(readFileSync(path.join(f.old, 'stats.json'), 'utf8'), source)
  assert.ok(f.logs.some(line => line.includes('Cannot migrate')))
  assert.equal(readdirSync(f.next).filter(name => name.endsWith('.tmp')).length, 0)
  rmSync(path.join(f.next, 'stats.json'), { recursive: true })
  writeFileSync(path.join(f.old, 'stats.json'), JSON.stringify({ ...f.snapshot, version: 99 }))
  f.migrate()
  assert.equal(existsSync(path.join(f.next, 'stats.json')), false)
  assert.throws(() => validateState({ mode: 'wrong' }))
})

test('atomic failure preserves previous snapshot, cleans temporary and permits retry', t => {
  const f = fixture(t), file = path.join(f.next, 'stats.json')
  atomicWrite(file, JSON.stringify(f.snapshot))
  const before = readFileSync(file, 'utf8')
  assert.throws(() => atomicWrite(file, {} as string))
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(readdirSync(f.next).filter(name => name.endsWith('.tmp')).length, 0)
  atomicWrite(file, before)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('independent processes enforce one writer and require explicit crash recovery', async t => {
  const f = fixture(t)
  const moduleUrl = pathToFileURL(path.resolve('lib/storage.js')).href
  const code = `import { acquireWriterLock } from ${JSON.stringify(moduleUrl)}; const release = acquireWriterLock(process.argv[1]); console.log('locked'); setInterval(() => {}, 1000);`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.next], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  await new Promise<void>((resolve, reject) => { child.stdout.once('data', () => resolve()); child.once('error', reject); child.once('exit', () => reject(new Error('writer exited early'))) })
  assert.throws(() => acquireWriterLock(f.next), /storage is locked/)
  const competing = spawnSync(process.execPath, ['--input-type=module', '-e', code, f.next], { encoding: 'utf8' })
  assert.notEqual(competing.status, 0)
  assert.match(competing.stderr, /storage is locked/)
  const exited = new Promise(resolve => child.once('exit', resolve))
  child.kill('SIGKILL'); await exited
  assert.throws(() => acquireWriterLock(f.next), /after a crash/)
  rmSync(path.join(f.next, 'writer.lock'), { recursive: true })
  const release = acquireWriterLock(f.next); release(); release()
  acquireWriterLock(f.next)()
})
