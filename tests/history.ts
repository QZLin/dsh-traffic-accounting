import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Ledger } from '../lib/ledger.js'
import { queryTraffic, boundaries } from '../lib/reports.js'
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'traffic-query-'))
  const db = new Ledger(path.join(dir, 'traffic.sqlite'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return db
}
const base = Date.UTC(2026, 0, 1)
test('minute/hour/day, exact host, routes, denominator, stable sorting and pagination', (t) => {
  const db = fixture(t)
  for (const r of [
    {
      time: base,
      host: 'a.example',
      route: 'upstream',
      up: 10,
      down: 20,
      req: 1,
    },
    {
      time: base + 61000,
      host: 'a.example',
      route: 'direct',
      up: 30,
      down: 40,
      req: 2,
    },
    {
      time: base + 3600000,
      host: 'b.example',
      route: 'upstream',
      up: 50,
      down: 50,
      req: 1,
    },
  ])
    db.record(r)
  db.flush()
  const args = { fromMs: base, toMs: base + 86400000 }
  const report = queryTraffic(db, args)
  assert.equal(report.totals!.totalBytes, 200)
  assert.equal(report.hostCount, 2)
  assert.equal(report.hosts[0].host, 'a.example')
  assert.equal(report.hosts[0].routes.length, 2)
  assert.equal(report.hosts[0].share, 50)
  assert.equal(
    queryTraffic(db, { ...args, search: 'a', limit: 1 }).hosts[0].share,
    50
  )
  assert.equal(
    queryTraffic(db, { ...args, offset: 1 }).hosts[0].host,
    'b.example'
  )
  assert.equal(queryTraffic(db, { ...args, host: 'example' }).hosts.length, 0)
  assert.equal(
    queryTraffic(db, { ...args, resolution: 'minute' }).trends.length,
    3
  )
  assert.equal(
    queryTraffic(db, { ...args, resolution: 'hour' }).trends.length,
    2
  )
  assert.equal(
    queryTraffic(db, { ...args, resolution: 'day' }).trends.length,
    1
  )
  assert.equal(report.hosts[0].firstSeen, base)
  assert.equal(report.hosts[0].lastSeen, base + 60000)
  assert.equal(
    queryTraffic(db, { fromMs: base + 60000, toMs: base + 120000 }).totals!
      .totalBytes,
    70
  )
  assert.equal(
    queryTraffic(db, { fromMs: base + 120000, toMs: base + 180000 }).hostCount,
    0
  )
})
test('ranges, calendar timezone, minute alignment, since and duration', (t) => {
  const db = fixture(t),
    now = base + 12 * 3600000 + 12345
  assert.equal(boundaries(db, { range: 'today' }, now).start, base)
  assert.equal(boundaries(db, { range: 'yesterday' }, now).end, base)
  assert.equal(
    boundaries(db, { range: 'today', timezoneOffset: -480 }, now).start,
    base - 8 * 3600000
  )
  assert.equal(
    boundaries(db, { durationMs: 3600000 }, now).start,
    base + 11 * 3600000
  )
  assert.equal(boundaries(db, { fromMs: base + 1234 }, now).start, base)
  for (const range of ['all', '1h', '6h', '24h', '7d', '30d'])
    assert.ok(boundaries(db, { range }, now).end > 0)
  for (const args of [
    { fromMs: base, durationMs: 60000 },
    { range: 'today', markId: 1 },
    { fromMs: 0, toMs: 0 },
    { durationMs: 0 },
    { range: 'bad' },
    { resolution: 'second' },
    { unknown: 1 },
  ])
    assert.throws(() => boundaries(db, args, now))
  for (const args of [
    { sortBy: 'x; DROP TABLE traffic_hosts' },
    { limit: 0 },
    { offset: -1 },
    { search: 1 },
    { host: 2 },
  ])
    assert.throws(() => queryTraffic(db, args))
})
test('meters persist, anchor reports and never change traffic totals', (t) => {
  const db = fixture(t)
  db.record({
    time: base,
    host: 'a',
    route: 'upstream',
    up: 10,
    down: 20,
    req: 1,
  })
  db.flush()
  db.meter({ name: 'Research', startTimeMs: base })
  const mark = db.meters()[0]
  assert.equal(
    queryTraffic(db, { markId: Number(mark.id) }).totals!.totalBytes,
    30
  )
  db.meter({ id: Number(mark.id), name: 'Renamed' })
  assert.equal(db.meters()[0].name, 'Renamed')
  db.db.prepare('DELETE FROM meter_marks WHERE id=?').run(mark.id)
  assert.equal(queryTraffic(db).totals!.totalBytes, 30)
  for (const body of [
    { name: '' },
    { name: 'x', startTimeMs: -1 },
    { name: 'x', startTimeMs: Date.now() + 10000 },
  ])
    assert.throws(() => db.meter(body))
})

test('IANA calendar boundaries handle daylight saving transitions without server timezone drift', (t) => {
  const db = fixture(t),
    now = Date.UTC(2026, 2, 8, 18)
  const today = boundaries(
    db,
    { range: 'today', timeZone: 'America/New_York' },
    now
  )
  const yesterday = boundaries(
    db,
    { range: 'yesterday', timeZone: 'America/New_York' },
    now
  )
  assert.equal(today.start, Date.UTC(2026, 2, 8, 5))
  assert.equal(yesterday.start, Date.UTC(2026, 2, 7, 5))
  assert.equal(yesterday.end, today.start)
  assert.equal(
    boundaries(db, { range: 'today', timeZone: 'Asia/Shanghai' }, now).start,
    Date.UTC(2026, 2, 8, 16)
  )
  assert.throws(() =>
    boundaries(db, { range: 'today', timeZone: 'invalid-zone' }, now)
  )
})
