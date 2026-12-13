import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { secureDirectory } from './storage.js'

export interface Delta {
  time: number
  host: string
  route: string
  up: number
  down: number
  req: number
}
export class Ledger {
  db: DatabaseSync
  pending = new Map<string, Delta>()
  error = ''
  lastFlush = 0
  closed = false
  table: string
  constructor(
    public file: string,
    public width = 60000
  ) {
    this.table =
      width === 1000 ? 'traffic_second_buckets' : 'traffic_minute_buckets'
    secureDirectory(path.dirname(file))
    this.db = new DatabaseSync(file)
    try {
      chmodSync(file, 0o600)
      this.db.exec(
        'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000'
      )
      const version = Number(
        this.db.prepare('PRAGMA user_version').get()!.user_version
      )
      if (version > 1) throw new Error('Unsupported traffic schema version')
      this.db.exec(
        `BEGIN;
      CREATE TABLE IF NOT EXISTS traffic_hosts(id INTEGER PRIMARY KEY,host TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS traffic_minute_buckets(minute_start_ms INTEGER NOT NULL,host_id INTEGER NOT NULL REFERENCES traffic_hosts(id),route TEXT NOT NULL,upload_bytes INTEGER NOT NULL,download_bytes INTEGER NOT NULL,transactions INTEGER NOT NULL,connections INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(minute_start_ms,host_id,route));
      CREATE INDEX IF NOT EXISTS host_time ON traffic_minute_buckets(host_id,minute_start_ms);
      CREATE INDEX IF NOT EXISTS route_time ON traffic_minute_buckets(route,minute_start_ms);
      CREATE TABLE IF NOT EXISTS traffic_meta(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meter_marks(id INTEGER PRIMARY KEY,name TEXT NOT NULL,start_time_ms INTEGER NOT NULL,created_at_ms INTEGER NOT NULL,description TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS traffic_event_minutes(minute_start_ms INTEGER,event TEXT,host TEXT,count INTEGER NOT NULL,PRIMARY KEY(minute_start_ms,event,host));
      PRAGMA user_version=1; COMMIT;`.replaceAll(
          'traffic_minute_buckets',
          this.table
        )
      )
      this.db
        .prepare('INSERT OR IGNORE INTO traffic_meta VALUES (?,?)')
        .run('startedAt', Date.now())
      this.lastFlush = Number(
        this.db
          .prepare('SELECT value FROM traffic_meta WHERE key=?')
          .get('lastFlush')?.value ?? 0
      )
      if (this.db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
        throw new Error('Traffic database quick check failed')
    } catch (e) {
      this.db.close()
      throw e
    }
  }
  prepare(sql: string) {
    return this.db.prepare(sql.replaceAll('traffic_minute_buckets', this.table))
  }
  record(event: Delta) {
    const time = Math.floor(event.time / this.width) * this.width
    const key = JSON.stringify([time, event.host, event.route])
    const row = this.pending.get(key) ?? {
      ...event,
      time,
      up: 0,
      down: 0,
      req: 0,
    }
    row.up += event.up
    row.down += event.down
    row.req += event.req
    this.pending.set(key, row)
  }
  transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (e) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw e
    }
  }
  flush(maxRows = Infinity) {
    if (this.closed || !this.pending.size) return
    const batch = []
    for (const entry of this.pending) {
      batch.push(entry)
      if (batch.length >= maxRows) break
    }
    try {
      const host = this.db.prepare(
        'INSERT OR IGNORE INTO traffic_hosts(host) VALUES (?)'
      )
      const insert = this.prepare(
        `INSERT INTO traffic_minute_buckets(minute_start_ms,host_id,route,upload_bytes,download_bytes,transactions,connections) VALUES (?,(SELECT id FROM traffic_hosts WHERE host=?),?,?,?,?,?) ON CONFLICT(minute_start_ms,host_id,route) DO UPDATE SET upload_bytes=upload_bytes+excluded.upload_bytes,download_bytes=download_bytes+excluded.download_bytes,transactions=transactions+excluded.transactions,connections=connections+excluded.transactions`
      )
      const events = this.db.prepare(
        'INSERT INTO traffic_event_minutes VALUES (?,?,?,?) ON CONFLICT(minute_start_ms,event,host) DO UPDATE SET count=count+excluded.count'
      )
      const time = Date.now()
      this.transaction(() => {
        for (const [, row] of batch) {
          host.run(row.host)
          insert.run(
            row.time,
            row.host,
            row.route,
            row.up,
            row.down,
            row.req,
            row.req
          )
          if (row.req && ['blocked', 'fallback'].includes(row.route))
            events.run(row.time, row.route, row.host, row.req)
        }
        this.db
          .prepare('INSERT OR REPLACE INTO traffic_meta VALUES (?,?)')
          .run('lastFlush', time)
      })
      for (const [key] of batch) this.pending.delete(key)
      this.lastFlush = time
      this.error = ''
    } catch (e) {
      this.error = e.message
    }
  }
  summary() {
    const totals = this.db
      .prepare(
        'SELECT COALESCE(SUM(upload_bytes),0) AS up,COALESCE(SUM(download_bytes),0) AS down,COALESCE(SUM(transactions),0) AS req,COALESCE(SUM(connections),0) AS connections FROM traffic_minute_buckets'
      )
      .get()!
    const routes = this.db
      .prepare(
        'SELECT route,SUM(upload_bytes) AS up,SUM(download_bytes) AS down,SUM(transactions) AS req FROM traffic_minute_buckets GROUP BY route'
      )
      .all()
    return {
      startedAt: Number(
        this.db
          .prepare('SELECT value FROM traffic_meta WHERE key=?')
          .get('startedAt')!.value
      ),
      totals: { up: totals.up, down: totals.down, req: totals.req },
      connections: Number(totals.connections),
      byRoute: Object.fromEntries(
        routes.map((r) => [r.route, { up: r.up, down: r.down, req: r.req }])
      ),
    }
  }
  deleteMeter(id: number) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid meter id')
    this.transaction(() =>
      this.db.prepare('DELETE FROM meter_marks WHERE id=?').run(id)
    )
  }
  status() {
    return {
      file: this.file,
      size: existsSync(this.file) ? statSync(this.file).size : 0,
      walSize: existsSync(this.file + '-wal')
        ? statSync(this.file + '-wal').size
        : 0,
      lastFlush: this.lastFlush,
      error: this.error,
      pending: this.pending.size,
      healthy: !this.error,
    }
  }
  meters() {
    return this.db
      .prepare(
        'SELECT id,name,start_time_ms AS startTimeMs,created_at_ms AS createdAtMs,description FROM meter_marks ORDER BY start_time_ms DESC,id DESC'
      )
      .all()
  }
  meter(body: any) {
    if (
      !body ||
      typeof body.name !== 'string' ||
      !body.name.trim() ||
      body.name.length > 120
    )
      throw new Error('Invalid meter name')
    if (
      body.description !== undefined &&
      (typeof body.description !== 'string' || body.description.length > 2000)
    )
      throw new Error('Invalid meter description')
    if (
      Object.keys(body).some(
        (k) => !['id', 'name', 'startTimeMs', 'description'].includes(k)
      )
    )
      throw new Error('Unknown meter argument')
    const time = body.startTimeMs ?? Date.now()
    if (!Number.isSafeInteger(time) || time < 0 || time > Date.now())
      throw new Error('Invalid meter timestamp')
    if (body.id !== undefined) {
      if (!Number.isSafeInteger(body.id)) throw new Error('Invalid meter id')
      this.db
        .prepare(
          'UPDATE meter_marks SET name=?,description=COALESCE(?,description) WHERE id=?'
        )
        .run(body.name.trim(), body.description ?? null, body.id)
    } else
      this.db
        .prepare(
          'INSERT INTO meter_marks(name,start_time_ms,created_at_ms,description) VALUES (?,?,?,?)'
        )
        .run(
          body.name.trim(),
          Math.floor(time / 60000) * 60000,
          Date.now(),
          body.description ?? ''
        )
  }
  clear() {
    this.transaction(() => {
      this.db.exec(
        'DELETE FROM traffic_minute_buckets; DELETE FROM traffic_event_minutes; DELETE FROM meter_marks; DELETE FROM traffic_hosts'
      )
      this.db
        .prepare('INSERT OR REPLACE INTO traffic_meta VALUES (?,?)')
        .run('startedAt', Date.now())
    })
    this.pending.clear()
  }
  close() {
    if (this.closed) return
    this.flush()
    if (this.error)
      throw new Error(`Uncommitted traffic retained in memory: ${this.error}`)
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    this.db.close()
    this.closed = true
  }
}
