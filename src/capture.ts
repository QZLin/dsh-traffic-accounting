import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  openSync,
  existsSync,
  createWriteStream,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  renameSync,
} from 'node:fs'
import { once } from 'node:events'
import path from 'node:path'
import { Ledger, type Delta } from './ledger.js'
import { boundaries } from './queries.js'
import { atomicWrite, secureDirectory } from './storage.js'

export function csv(value: unknown) {
  let text = String(value ?? '')
  if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text
  return '"' + text.replace(/"/g, '""') + '"'
}
export async function writeCsv(
  file: string,
  headers: string[],
  rows: Iterable<unknown[]>
) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  const stream = createWriteStream(temporary, { flags: 'wx', mode: 0o600 })
  let failure: Error | undefined
  stream.on('error', (e) => {
    failure = e
  })
  try {
    if (!stream.write(headers.map(csv).join(',') + '\r\n'))
      await once(stream, 'drain')
    let count = 0
    for (const row of rows) {
      if (failure) throw failure
      if (!stream.write(row.map(csv).join(',') + '\r\n'))
        await once(stream, 'drain')
      if (++count % 500 === 0)
        await new Promise<void>((resolve) => setImmediate(resolve))
    }
    stream.end()
    await once(stream, 'close')
    if (failure) throw failure
    if (statSync(temporary).size === 0) throw new Error('Empty export file')
    const fd = openSync(temporary, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, file)
  } catch (e) {
    stream.destroy()
    rmSync(temporary, { force: true })
    throw e
  }
}
interface Session {
  id: string
  start: number
  end?: number
  state: string
  error?: string
}
export class Captures {
  active?: {
    meta: Session
    ledger: Ledger
    totals: { uploadBytes: number; downloadBytes: number; transactions: number }
  }
  stalled = new Map<string, Ledger>()
  recovering = new Set<string>()
  jobs = new Set<Promise<any>>()
  sessionsDir: string
  exportsDir: string
  constructor(public directory: string) {
    this.sessionsDir = path.join(directory, 'sessions')
    this.exportsDir = path.join(directory, 'exports')
    secureDirectory(this.sessionsDir)
    secureDirectory(this.exportsDir)
    // A crash between database creation and metadata creation must still be recoverable.
    for (const name of readdirSync(this.sessionsDir).filter((n) =>
      n.endsWith('.sqlite')
    )) {
      const id = name.slice(0, -7)
      this.validId(id)
      if (!existsSync(path.join(this.sessionsDir, id + '.json')))
        this.save({
          id,
          start: Math.floor(
            statSync(path.join(this.sessionsDir, name)).birthtimeMs
          ),
          state: 'interrupted',
          error:
            'Session metadata was interrupted; start time uses file creation time',
        })
    }
  }
  sessions(): Session[] {
    return readdirSync(this.sessionsDir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => {
        let s: Session
        try {
          s = JSON.parse(readFileSync(path.join(this.sessionsDir, n), 'utf8'))
        } catch (e) {
          s = {
            id: n.slice(0, -5),
            start: Math.floor(
              statSync(path.join(this.sessionsDir, n)).birthtimeMs
            ),
            state: 'interrupted',
            error: 'Unreadable session metadata: ' + e.message,
          }
        }
        return {
          ...s,
          state: this.recovering.has(s.id)
            ? 'exporting'
            : this.active?.meta.id === s.id
              ? s.state
              : s.state === 'active'
                ? 'interrupted'
                : s.state,
        }
      })
  }
  exports() {
    return readdirSync(this.exportsDir)
      .filter((n) => n.endsWith('.csv'))
      .map((filename) => {
        const id = filename.slice(0, -4),
          file = this.exportPath(id)
        let metadata: any
        try {
          metadata = JSON.parse(
            readFileSync(path.join(this.exportsDir, id + '.json'), 'utf8')
          )
        } catch (e) {
          metadata = {
            id,
            filename,
            start: statSync(file).birthtimeMs,
            end: null,
            totalBytes: null,
            status: 'metadata-unavailable',
            error: e.message,
          }
        }
        return { ...metadata, id, filename, size: statSync(file).size }
      })
  }
  validId(id: string) {
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,100}$/.test(id))
      throw new Error('Invalid export/session id')
    return id
  }
  exportPath(id: string) {
    return path.join(this.exportsDir, this.validId(id) + '.csv')
  }
  save(meta: Session) {
    atomicWrite(
      path.join(this.sessionsDir, meta.id + '.json'),
      JSON.stringify(meta)
    )
  }
  start() {
    if (this.active) throw new Error('A capture is already active')
    const meta: Session = {
      id: randomUUID(),
      start: Date.now(),
      state: 'active',
    }
    const ledger = new Ledger(
      path.join(this.sessionsDir, meta.id + '.sqlite'),
      1000
    )
    // This isolated database uses second-aligned timestamps; it is never queried as permanent history.
    try {
      this.save(meta)
      this.active = {
        meta,
        ledger,
        totals: { uploadBytes: 0, downloadBytes: 0, transactions: 0 },
      }
    } catch (e) {
      ledger.close()
      throw e
    }
  }
  record(event: Delta) {
    if (!this.active) return
    this.active.ledger.record(event)
    this.active.totals.uploadBytes += event.up
    this.active.totals.downloadBytes += event.down
    this.active.totals.transactions += event.req
  }
  flush(maxRows = Infinity) {
    this.active?.ledger.flush(maxRows)
    for (const ledger of this.stalled.values()) ledger.flush(maxRows)
  }
  pendingLedgers() {
    return [
      ...(this.active ? [this.active.ledger] : []),
      ...this.stalled.values(),
    ]
  }
  status() {
    return {
      active: this.active
        ? {
            ...this.active.meta,
            persistence: this.active.ledger.status(),
            totals: { ...this.active.totals },
          }
        : null,
      sessions: this.sessions(),
      exports: this.exports(),
    }
  }
  async stop() {
    if (!this.active) throw new Error('No active capture')
    const { meta, ledger } = this.active
    this.active = undefined
    meta.end = Date.now()
    meta.state = 'stopped'
    this.stalled.set(meta.id, ledger)
    try {
      while (ledger.pending.size) {
        ledger.flush(2000)
        if (ledger.error) break
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      if (ledger.error) throw new Error(ledger.error)
      ledger.close()
      this.stalled.delete(meta.id)
      this.save(meta)
      return await this.recover(meta.id)
    } catch (e) {
      meta.state = 'export-failed'
      meta.error = e.message
      try {
        this.save(meta)
      } catch {}
      throw e
    }
  }

  async recover(id: string) {
    this.validId(id)
    if (this.active?.meta.id === id)
      throw new Error('Stop the active capture first')
    if (this.recovering.has(id))
      throw new Error('Capture export is already running')
    const pending = this.stalled.get(id)
    if (pending) {
      pending.flush()
      if (pending.error) throw new Error(pending.error)
      pending.close()
      this.stalled.delete(id)
    }
    if (!existsSync(path.join(this.sessionsDir, id + '.sqlite')))
      throw new Error('Capture database is missing')
    const meta = this.sessions().find((s) => s.id === id)
    if (!meta) throw new Error('Unknown capture session')
    const ledger = new Ledger(path.join(this.sessionsDir, id + '.sqlite'), 1000)
    this.recovering.add(id)
    try {
      ledger.close()
      const summary = await this.exportWorker(
        ledger.file,
        this.exportPath(id),
        'capture',
        0,
        Number.MAX_SAFE_INTEGER
      )
      meta.end ??= Number(summary.last ?? meta.start) + 1000
      atomicWrite(
        path.join(this.exportsDir, id + '.json'),
        JSON.stringify({
          id,
          filename: id + '.csv',
          start: meta.start,
          end: meta.end,
          durationMs: meta.end - meta.start,
          ...summary,
          status: 'complete',
          kind: 'second-capture',
        })
      )
      ledger.close()
      for (const suffix of ['.sqlite', '.sqlite-wal', '.sqlite-shm', '.json'])
        rmSync(path.join(this.sessionsDir, id + suffix), { force: true })
    } catch (e) {
      meta.state = 'export-failed'
      meta.error = e.message
      this.save(meta)
      if (!ledger.closed) {
        ledger.db.close()
        ledger.closed = true
      }
      throw e
    } finally {
      this.recovering.delete(id)
    }
  }
  discard(id: string) {
    this.validId(id)
    if (this.recovering.has(id)) throw new Error('Capture export is running')
    const pending = this.stalled.get(id)
    if (pending) {
      pending.pending.clear()
      pending.close()
      this.stalled.delete(id)
    }
    if (this.active?.meta.id === id)
      throw new Error('Cannot discard an active capture')
    for (const suffix of ['.sqlite', '.sqlite-wal', '.sqlite-shm', '.json'])
      rmSync(path.join(this.sessionsDir, id + suffix), { force: true })
  }
  deleteExport(id: string) {
    rmSync(this.exportPath(id))
    rmSync(path.join(this.exportsDir, id + '.json'), { force: true })
  }
  close() {
    for (const pending of this.stalled.values()) pending.close()
    this.stalled.clear()
    if (this.active) {
      const { meta, ledger } = this.active
      meta.state = 'interrupted'
      meta.end = Date.now()
      this.save(meta)
      ledger.close()
      this.active = undefined
    }
  }
  exportWorker(
    file: string,
    output: string,
    kind: string,
    start: number,
    end: number,
    host?: string,
    search?: string
  ): Promise<any> {
    const job = new Promise((resolve, reject) => {
      let result: any
      const worker = new Worker(
        new URL('./export-worker.js', import.meta.url),
        { workerData: { file, output, kind, start, end, host, search } }
      )
      worker.once('message', (value) => {
        result = value
      })
      worker.once('error', reject)
      worker.once('exit', (code) => {
        if (code !== 0 || !result)
          reject(new Error('Export worker exited with code ' + code))
        else if (result.error) reject(new Error(result.error))
        else resolve(result.summary)
      })
    })
    this.jobs.add(job)
    job.then(
      () => this.jobs.delete(job),
      () => this.jobs.delete(job)
    )
    return job
  }
  async closeAsync() {
    await Promise.allSettled([...this.jobs])
    this.close()
  }
  async permanent(ledger: Ledger, args: any, kind: string) {
    if (!['hosts', 'minutes'].includes(kind))
      throw new Error('Invalid export kind')
    if (
      Object.keys(args).some(
        (k) =>
          ![
            'fromMs',
            'toMs',
            'durationMs',
            'markId',
            'range',
            'timeZone',
            'timezoneOffset',
            'host',
            'search',
          ].includes(k)
      )
    )
      throw new Error('Unknown export argument')
    for (const k of ['host', 'search'])
      if (
        args[k] !== undefined &&
        (typeof args[k] !== 'string' || args[k].length > 512)
      )
        throw new Error('Invalid export filter')
    const { start, end } = boundaries(ledger, args)
    const id = 'permanent-' + Date.now() + '-' + randomUUID()
    const summary = await this.exportWorker(
      ledger.file,
      this.exportPath(id),
      kind,
      start,
      end,
      args.host?.toLowerCase(),
      args.search?.toLowerCase()
    )
    atomicWrite(
      path.join(this.exportsDir, id + '.json'),
      JSON.stringify({
        id,
        filename: id + '.csv',
        start,
        end,
        ...summary,
        status: 'complete',
        kind: 'permanent-' + kind,
      })
    )
    return id
  }
}
