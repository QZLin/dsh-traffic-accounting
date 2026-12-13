import { DatabaseSync } from 'node:sqlite'
import { workerData, parentPort } from 'node:worker_threads'
import { writeCsv } from './capture.js'
const { file, output, kind, start, end, host, search } = workerData
const db = new DatabaseSync(file, { readOnly: true })
try {
  db.exec('BEGIN')
  const table =
    kind === 'capture' ? 'traffic_second_buckets' : 'traffic_minute_buckets'
  const filter =
    (host ? ' AND host=?' : '') + (search ? ' AND instr(host,?)>0' : '')
  const params = [
    start,
    end,
    ...(host ? [host] : []),
    ...(search ? [search] : []),
  ]
  const sql =
    kind === 'hosts'
      ? `SELECT host,SUM(upload_bytes) AS up,SUM(download_bytes) AS down,SUM(transactions) AS req FROM ${table} JOIN traffic_hosts ON id=host_id WHERE minute_start_ms>=? AND minute_start_ms<?${filter} GROUP BY host_id ORDER BY host`
      : `SELECT minute_start_ms,host,route,upload_bytes AS up,download_bytes AS down,transactions AS req FROM ${table} JOIN traffic_hosts ON id=host_id WHERE minute_start_ms>=? AND minute_start_ms<?${filter} ORDER BY minute_start_ms,host,route`
  const rows = db.prepare(sql).iterate(...params)
  function* values() {
    for (const r of rows)
      yield kind === 'hosts'
        ? [r.host, r.up, r.down, Number(r.up) + Number(r.down), r.req]
        : [
            new Date(Number(r.minute_start_ms)).toISOString(),
            r.minute_start_ms,
            r.host,
            r.route,
            r.up,
            r.down,
            Number(r.up) + Number(r.down),
            r.req,
          ]
  }
  await writeCsv(
    output,
    kind === 'hosts'
      ? [
          'Host',
          'Upload bytes',
          'Download bytes',
          'Total bytes',
          'Transactions',
        ]
      : [
          'UTC timestamp',
          'Epoch ms',
          'Host',
          'Route',
          'Upload bytes',
          'Download bytes',
          'Total bytes',
          'Transactions',
        ],
    values()
  )
  const summary = db
    .prepare(
      `SELECT COALESCE(SUM(upload_bytes),0) AS uploadBytes,COALESCE(SUM(download_bytes),0) AS downloadBytes,COALESCE(SUM(transactions),0) AS transactions,COUNT(DISTINCT host_id) AS hostCount,MAX(minute_start_ms) AS last FROM ${table} JOIN traffic_hosts ON id=host_id WHERE minute_start_ms>=? AND minute_start_ms<?${filter}`
    )
    .get(...params)!
  db.exec('COMMIT')
  parentPort!.postMessage({
    ok: true,
    summary: {
      ...summary,
      totalBytes: Number(summary.uploadBytes) + Number(summary.downloadBytes),
    },
  })
} catch (e) {
  parentPort!.postMessage({ error: e.message })
} finally {
  db.close()
}
