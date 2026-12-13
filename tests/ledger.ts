import assert from 'node:assert/strict'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Ledger } from '../lib/ledger.js'
import { Captures, csv, writeCsv } from '../lib/capture.js'
import { queryLedger } from '../lib/queries.js'
import { createRecorder } from '../lib/proxy.js'
function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'traffic-ledger-'))
  const ledger = new Ledger(path.join(directory, 'traffic.sqlite'))
  t.after(() => {
    if (!ledger.closed) ledger.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { directory, ledger }
}
const event = {
  time: Date.UTC(2026, 1, 1),
  host: 'a.example',
  route: 'upstream',
  up: 10,
  down: 20,
  req: 1,
}
test('schema, WAL, foreign keys, full sync, UPSERT, reopen, meter persistence, no expiration', (t) => {
  const { ledger } = fixture(t)
  assert.equal(ledger.db.prepare('PRAGMA user_version').get()!.user_version, 1)
  assert.equal(
    ledger.db.prepare('PRAGMA journal_mode').get()!.journal_mode,
    'wal'
  )
  assert.equal(ledger.db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1)
  assert.equal(ledger.db.prepare('PRAGMA synchronous').get()!.synchronous, 2)
  ledger.record(event)
  ledger.record({ ...event, time: event.time + 1 })
  ledger.flush()
  assert.equal(
    ledger.db.prepare('SELECT COUNT(*) AS n FROM traffic_minute_buckets').get()!
      .n,
    1
  )
  assert.equal(queryLedger(ledger).totals!.totalBytes, 60)
  ledger.meter({ name: 'Project', startTimeMs: event.time })
  ledger.close()
  const reopened = new Ledger(ledger.file)
  assert.equal(queryLedger(reopened).totals!.transactions, 2)
  assert.equal(reopened.meters()[0].name, 'Project')
  reopened.record({ ...event, time: Date.now() })
  reopened.flush()
  assert.equal(
    reopened.db
      .prepare('SELECT COUNT(*) AS n FROM traffic_minute_buckets')
      .get()!.n,
    2
  )
  reopened.close()
})
test('unsupported schema fails and corrupt files do not silently become fresh ledgers', (t) => {
  const { directory } = fixture(t),
    file = path.join(directory, 'future.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA user_version=99')
  db.close()
  assert.throws(() => new Ledger(file), /Unsupported/)
  const corrupt = path.join(directory, 'corrupt.sqlite')
  writeFileSync(corrupt, 'corrupt database')
  assert.throws(() => new Ledger(corrupt))
  assert.equal(readFileSync(corrupt, 'utf8'), 'corrupt database')
})
test('transaction rollback, locked write retains pending batch and retries exactly once', (t) => {
  const { ledger } = fixture(t)
  assert.throws(() =>
    ledger.transaction(() => {
      ledger.db
        .prepare('INSERT INTO traffic_hosts(host) VALUES (?)')
        .run('rollback')
      throw new Error('rollback')
    })
  )
  assert.equal(
    ledger.db.prepare('SELECT COUNT(*) AS n FROM traffic_hosts').get()!.n,
    0
  )
  const blocker = new DatabaseSync(ledger.file)
  blocker.exec('BEGIN IMMEDIATE')
  ledger.record(event)
  ledger.flush()
  assert.ok(ledger.error)
  assert.equal(ledger.pending.size, 1)
  assert.equal(ledger.lastFlush, 0)
  blocker.exec('ROLLBACK')
  blocker.close()
  ledger.flush()
  assert.equal(ledger.pending.size, 0)
  assert.equal(ledger.error, '')
  ledger.flush()
  assert.equal(queryLedger(ledger).totals!.totalBytes, 30)
})
test('large host counts, SQL search, pagination, route aggregation, clear ignores live caches', (t) => {
  const { ledger } = fixture(t)
  for (let i = 0; i < 2500; i++)
    ledger.record({
      ...event,
      host: `host-${String(i).padStart(4, '0')}.example`,
    })
  ledger.flush()
  assert.equal(queryLedger(ledger).hostCount, 2500)
  assert.equal(
    queryLedger(ledger, { offset: 2000, limit: 100 }).hosts.length,
    100
  )
  const filtered = queryLedger(ledger, { search: 'host-0000' })
  assert.equal(filtered.hostCount, 1)
  assert.equal(filtered.hosts[0].share, 100 / 2500)
  ledger.meter({ name: 'Clear' })
  ledger.record(event)
  ledger.clear()
  ledger.flush()
  assert.equal(queryLedger(ledger).hostCount, 0)
  assert.equal(ledger.meters().length, 0)
  ledger.record(event)
  ledger.flush()
  assert.equal(queryLedger(ledger).totals!.totalBytes, 30)
})
test('independent second capture aggregates, stops, exports and deletes only its temporary database', async (t) => {
  const { directory, ledger } = fixture(t),
    captures = new Captures(directory)
  const recorder = createRecorder(
    () => event.time,
    (e) => {
      ledger.record(e)
      captures.record(e)
    }
  )
  recorder.request('a.example', 'upstream', 'enabled')
  recorder.traffic('a.example', 'upstream', 'enabled', 10, 20)
  ledger.flush()
  assert.equal(queryLedger(ledger).totals!.totalBytes, 30)
  captures.start()
  assert.throws(() => captures.start(), /already active/)
  const id = captures.active!.meta.id
  recorder.request('a.example', 'upstream', 'enabled')
  recorder.traffic('a.example', 'upstream', 'enabled', 10, 20)
  captures.record({ ...event, time: event.time + 1000, route: 'direct' })
  captures.flush()
  ledger.flush()
  assert.equal(queryLedger(ledger).totals!.totalBytes, 60)
  assert.equal(
    captures
      .active!.ledger.prepare(
        'SELECT COUNT(*) AS n FROM traffic_minute_buckets'
      )
      .get()!.n,
    2
  )
  await captures.stop()
  assert.equal(captures.active, undefined)
  assert.equal(captures.sessions().length, 0)
  assert.equal(
    existsSync(path.join(captures.sessionsDir, id + '.sqlite')),
    false
  )
  const file = readFileSync(captures.exportPath(id), 'utf8')
  assert.match(file, /UTC timestamp/)
  assert.match(file, /a.example/)
  assert.match(file, /direct/)
  assert.equal(captures.exports()[0].totalBytes, 60)
  ledger.clear()
  assert.equal(new Captures(directory).exports().length, 1)
  assert.equal(queryLedger(ledger).totals!.totalBytes, 0)
})
test('export failure preserves session, recovery after restart, explicit discard and no automatic resume', async (t) => {
  const { directory } = fixture(t),
    captures = new Captures(directory)
  captures.start()
  captures.record(event)
  captures.flush()
  const id = captures.active!.meta.id
  mkdirSync(captures.exportPath(id))
  await assert.rejects(captures.stop())
  assert.equal(captures.sessions()[0].state, 'export-failed')
  assert.equal(
    existsSync(path.join(captures.sessionsDir, id + '.sqlite')),
    true
  )
  rmSync(captures.exportPath(id), { recursive: true })
  const restarted = new Captures(directory)
  assert.equal(restarted.active, undefined)
  await restarted.recover(id)
  assert.equal(restarted.exports().length, 1)
  restarted.start()
  const second = restarted.active!.meta.id
  restarted.record(event)
  restarted.close()
  assert.equal(new Captures(directory).sessions()[0].state, 'interrupted')
  restarted.discard(second)
  assert.equal(restarted.sessions().length, 0)
  restarted.deleteExport(id)
  assert.equal(restarted.exports().length, 0)
})
test('streamed RFC4180 CSV protects formulas and permanent exports use query boundaries', async (t) => {
  const { directory, ledger } = fixture(t),
    captures = new Captures(directory)
  assert.equal(csv('=SUM(A1)'), '"\'=SUM(A1)"')
  assert.equal(csv('a,"b\nc'), '"a,""b\nc"')
  let yielded = false
  function* rows() {
    for (let i = 0; i < 20000; i++) yield [i, 'a,"b\nc', '=formula']
  }
  setImmediate(() => {
    yielded = true
  })
  await writeCsv(
    path.join(directory, 'large.csv'),
    ['n', 'host', 'formula'],
    rows()
  )
  assert.equal(yielded, true)
  ledger.record(event)
  ledger.record({ ...event, time: event.time + 60000 })
  ledger.flush()
  const id = await captures.permanent(
    ledger,
    { fromMs: event.time, toMs: event.time + 60000 },
    'minutes'
  )
  const contents = readFileSync(captures.exportPath(id), 'utf8')
  assert.equal(contents.split('\r\n').length, 3)
  assert.equal(queryLedger(ledger).totals!.totalBytes, 60)
  for (const id of ['../traffic.sqlite', '/etc/passwd', 'a.csv', 'a%2f'])
    assert.throws(() => captures.exportPath(id))
})

test('orphan database creation and interrupted export scratch files remain recoverable', async (t) => {
  const { directory } = fixture(t),
    captures = new Captures(directory),
    id = 'orphan-session'
  const ledger = new Ledger(
    path.join(captures.sessionsDir, id + '.sqlite'),
    1000
  )
  ledger.record(event)
  ledger.close()
  const restarted = new Captures(directory)
  assert.equal(restarted.sessions()[0].state, 'interrupted')
  await restarted.recover(id)
  assert.equal(restarted.exports()[0].totalBytes, 30)
})
test('blocked event summaries are persisted, queryable and cleared in the permanent transaction', (t) => {
  const { ledger } = fixture(t)
  ledger.record({ ...event, route: 'blocked', up: 0, down: 0 })
  ledger.flush()
  assert.equal(queryLedger(ledger).events[0].count, 1)
  ledger.clear()
  assert.equal(queryLedger(ledger).events.length, 0)
})

test('full database errors retain deltas and recover after increasing available page count', (t) => {
  const { ledger } = fixture(t),
    pages = Number(ledger.db.prepare('PRAGMA page_count').get()!.page_count)
  ledger.db.exec('PRAGMA max_page_count=' + pages)
  for (let i = 0; i < 500; i++)
    ledger.record({
      ...event,
      host: 'long-' + i + 'x'.repeat(200) + '.example',
    })
  ledger.flush()
  assert.match(ledger.error, /full/i)
  assert.equal(ledger.pending.size, 500)
  ledger.db.exec('PRAGMA max_page_count=100000')
  ledger.flush()
  assert.equal(ledger.pending.size, 0)
  assert.equal(queryLedger(ledger).hostCount, 500)
})
test('runtime flush can yield between bounded transactions without losing or duplicating deltas', (t) => {
  const { ledger } = fixture(t)
  for (let i = 0; i < 10; i++) ledger.record({ ...event, host: 'host-' + i })
  ledger.flush(3)
  assert.equal(ledger.pending.size, 7)
  assert.equal(queryLedger(ledger).hostCount, 3)
  ledger.flush(3)
  ledger.flush()
  assert.equal(queryLedger(ledger).hostCount, 10)
})
test('a stopped capture retains failed pending writes, accepts no new bytes and can retry export', async (t) => {
  const { directory } = fixture(t),
    captures = new Captures(directory)
  captures.start()
  captures.record(event)
  const id = captures.active!.meta.id,
    blocker = new DatabaseSync(captures.active!.ledger.file)
  blocker.exec('BEGIN IMMEDIATE')
  await assert.rejects(captures.stop())
  assert.equal(captures.active, undefined)
  assert.equal(captures.stalled.get(id)!.pending.size, 1)
  captures.record(event)
  assert.equal(captures.stalled.get(id)!.pending.size, 1)
  blocker.exec('ROLLBACK')
  blocker.close()
  await captures.recover(id)
  assert.equal(captures.exports()[0].totalBytes, 30)
})

test(
  'committed WAL data survives abrupt process termination and recovers on reopen',
  { skip: process.platform === 'win32' },
  (t) => {
    const { directory } = fixture(t),
      file = path.join(directory, 'crashed.sqlite'),
      module = pathToFileURL(path.resolve('lib/ledger.js')).href
    const child = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import {Ledger} from ${JSON.stringify(module)};const ledger=new Ledger(process.argv[1]);ledger.record(${JSON.stringify(event)});ledger.flush();process.kill(process.pid,'SIGKILL')`,
      file,
    ])
    assert.equal(child.signal, 'SIGKILL')
    assert.equal(existsSync(file + '-wal'), true)
    const recovered = new Ledger(file)
    assert.equal(queryLedger(recovered).totals!.totalBytes, 30)
    recovered.close()
  }
)

test('completed CSV without metadata is discoverable and explicitly deletable after restart', (t) => {
  const { directory } = fixture(t),
    captures = new Captures(directory)
  writeFileSync(
    captures.exportPath('orphan-export'),
    '"Host"\r\n"a.example"\r\n'
  )
  const restarted = new Captures(directory)
  assert.equal(restarted.exports()[0].status, 'metadata-unavailable')
  restarted.deleteExport('orphan-export')
  assert.equal(restarted.exports().length, 0)
})

test('read-only report worker leaves the proxy event loop free and closes explicitly', async (t) => {
  const { QueryService } = await import('../lib/query-service.js')
  const { ledger } = fixture(t)
  ledger.record(event)
  ledger.flush()
  const queries = new QueryService(ledger.file)
  let yielded = false
  setImmediate(() => {
    yielded = true
  })
  const result = await queries.call('report')
  assert.equal(yielded, true)
  assert.equal(result.totals.totalBytes, 30)
  assert.equal((await queries.call('summary')).totals.down, 20)
  await assert.rejects(queries.call('report', { range: 'invalid' }))
  assert.equal(queryLedger(ledger).totals!.totalBytes, 30)
  await queries.close()
  await assert.rejects(queries.call('report'), /closed/)
})
