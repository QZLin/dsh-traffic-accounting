import test from 'node:test'
import assert from 'node:assert/strict'
import { createRecorder } from '../lib/proxy.js'
import { queryTraffic } from '../lib/reports.js'

test('persisted history aggregates once at each resolution, compacts without altering totals', () => {
  let now = Date.UTC(2026, 0, 1)
  const recorder = createRecorder(() => now)
  recorder.request('a.example', 'upstream', 'enabled'); recorder.traffic('a.example', 'upstream', 'enabled', 10, 20)
  now += 61000
  recorder.traffic('a.example', 'upstream', 'enabled', 3, 4)
  let stats = recorder.snapshot()
  assert.equal(stats.history.minute.length, 2); assert.equal(stats.history.hour.length, 1); assert.equal(stats.history.day.length, 1)
  assert.deepEqual(stats.history.day[0], { t: Date.UTC(2026, 0, 1) / 1000, up: 13, down: 24, req: 1 })
  const restored = createRecorder(() => now); restored.restore(stats)
  assert.deepEqual(restored.snapshot().history, stats.history)
  assert.equal(queryTraffic(restored.snapshot(), { range: 'session' }).totals.totalBytes, 0)
  now += 100 * 86400000
  stats = restored.snapshot()
  assert.equal(stats.history.minute.length, 0); assert.equal(stats.history.hour.length, 0); assert.equal(stats.history.day.length, 1)
  assert.equal(stats.totals.up, 13); assert.equal(stats.totals.down, 24)
  const bounded = createRecorder(() => now, 30); bounded.restore(stats)
  assert.equal(bounded.snapshot().history.day.length, 0); assert.deepEqual(bounded.snapshot().totals, stats.totals)
  restored.reset(); assert.equal(restored.snapshot().history.day.length, 0); assert.equal(restored.snapshot().totals.req, 0)
})

test('legacy totals stay intact without fabricated history and reports validate arguments', () => {
  let now = Date.UTC(2026, 11, 13, 10)
  const recorder = createRecorder(() => now)
  recorder.traffic('a.example', 'upstream', 'enabled', 1, 2)
  const { history, ...legacy } = recorder.snapshot()
  const upgraded = createRecorder(() => now); upgraded.restore(legacy)
  assert.deepEqual(upgraded.snapshot().totals, legacy.totals); assert.deepEqual(upgraded.snapshot().history.day, [])
  upgraded.request('b.example', 'upstream', 'enabled'); upgraded.traffic('b.example', 'upstream', 'enabled', 30, 40)
  upgraded.traffic('c.example', 'upstream', 'enabled', 100, 1)
  for (const range of ['session', 'today', '7d', '30d', 'all']) {
    const report = queryTraffic(upgraded.snapshot(), { range, sortBy: 'uploadBytes' })
    assert.equal(report.hosts[0].host, 'c.example'); assert.ok(report.coverage.limitations)
  }
  assert.equal(queryTraffic(upgraded.snapshot(), { range: 'session', host: 'b.example' }).hosts.length, 1)
  for (const args of [{ range: 'bad' }, { limit: -1 }, { limit: 401 }, { sortBy: 'bad' }, { groupBy: 'bad' }, { resolution: 'bad' }, { toggle: true }, { host: 2 }]) assert.throws(() => queryTraffic(upgraded.snapshot(), args))
})

test('domain reports preserve legacy last-route attribution without inventing historical routes', () => {
  const recorder = createRecorder()
  recorder.request('api.example.com', 'upstream', 'enabled')
  recorder.traffic('api.example.com', 'upstream', 'enabled', 10, 90)
  const snapshot = recorder.snapshot()
  // Legacy records can have only a last-seen time.
  delete snapshot.hosts[0].first
  const cumulative = queryTraffic(snapshot, { range: 'all', host: 'api.example.com' })
  assert.equal(cumulative.hosts[0].firstSeen, null)
  assert.equal(cumulative.hosts[0].lastRoute, 'upstream')
  assert.equal(cumulative.hosts[0].totalBytes, 100)
  assert.equal(queryTraffic(snapshot, { range: 'today' }).hosts[0].lastRoute, null)
  assert.equal(queryTraffic(snapshot, { range: 'session' }).hosts[0].lastRoute, null)
  assert.equal(queryTraffic(snapshot, { host: 'example.com' }).hosts.length, 0, 'domain attribution uses exact destination names')
})
