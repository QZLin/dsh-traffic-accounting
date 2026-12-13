import { Ledger } from './ledger.js'
export function boundaries(ledger: Ledger, args: any = {}, now = Date.now()) {
  const allowed = [
    'fromMs',
    'toMs',
    'durationMs',
    'markId',
    'range',
    'resolution',
    'sortBy',
    'search',
    'host',
    'limit',
    'offset',
    'groupBy',
    'timezoneOffset',
    'timeZone',
  ]
  if (Object.keys(args).some((k) => !allowed.includes(k)))
    throw new Error('Unknown report argument')
  if (
    args.range !== undefined &&
    (typeof args.range !== 'string' ||
      !['all', 'today', 'yesterday', '1h', '6h', '24h', '7d', '30d'].includes(
        args.range
      ))
  )
    throw new Error('Invalid range')
  if (args.timeZone !== undefined) {
    if (typeof args.timeZone !== 'string' || args.timeZone.length > 100)
      throw new Error('Invalid timeZone')
    new Intl.DateTimeFormat('en', { timeZone: args.timeZone }).format(now)
  }
  const modes = [
    args.fromMs !== undefined,
    args.durationMs !== undefined,
    args.markId !== undefined,
    args.range !== undefined,
  ].filter(Boolean).length
  if (
    args.toMs !== undefined &&
    (args.durationMs !== undefined ||
      (args.range !== undefined && args.range !== 'all'))
  )
    throw new Error('Conflicting time ranges')
  if (modes > 1) throw new Error('Conflicting time ranges')
  const integer = (v, name) => {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error('Invalid ' + name)
    return v
  }
  let start = 0,
    end =
      args.toMs === undefined
        ? Math.floor(now / 60000) * 60000 + 60000
        : integer(args.toMs, 'toMs')
  if (args.fromMs !== undefined) start = integer(args.fromMs, 'fromMs')
  if (args.durationMs !== undefined) {
    const d = integer(args.durationMs, 'durationMs')
    if (!d) throw new Error('Invalid duration')
    start = Math.max(0, now - d)
  }
  if (args.markId !== undefined) {
    const mark = ledger.db
      .prepare('SELECT start_time_ms FROM meter_marks WHERE id=?')
      .get(integer(args.markId, 'markId'))
    if (!mark) throw new Error('Unknown meter')
    start = Number(mark.start_time_ms)
  }
  if (args.range !== undefined) {
    const offset = args.timezoneOffset ?? 0
    if (!Number.isInteger(offset) || Math.abs(offset) > 840)
      throw new Error('Invalid timezone offset')
    let today =
      Math.floor((now - offset * 60000) / 86400000) * 86400000 + offset * 60000
    let yesterday = today - 86400000
    if (args.timeZone !== undefined) {
      if (typeof args.timeZone !== 'string' || args.timeZone.length > 100)
        throw new Error('Invalid timeZone')
      const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: args.timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
      const parts = (time: number) =>
        Object.fromEntries(
          formatter
            .formatToParts(time)
            .filter((p) => p.type !== 'literal')
            .map((p) => [p.type, Number(p.value)])
        )
      const local = parts(now),
        target = Date.UTC(local.year, local.month - 1, local.day)
      const midnight = (date: number) => {
        let candidate = date
        for (let i = 0; i < 4; i++) {
          const p = parts(candidate)
          const represented = Date.UTC(
            p.year,
            p.month - 1,
            p.day,
            p.hour,
            p.minute,
            p.second
          )
          candidate += date - represented
        }
        return candidate
      }
      today = midnight(target)
      yesterday = midnight(target - 86400000)
    }
    const durations = {
      '1h': 3600000,
      '6h': 21600000,
      '24h': 86400000,
      '7d': 604800000,
      '30d': 2592000000,
    }
    if (args.range === 'today') start = today
    else if (args.range === 'yesterday') {
      start = yesterday
      end = today
    } else if (durations[args.range]) start = now - durations[args.range]
    else if (args.range !== 'all') throw new Error('Invalid range')
  }
  start = Math.floor(start / 60000) * 60000
  end = Math.floor(end / 60000) * 60000
  if (start >= end) throw new Error('Start must precede end')
  const resolution =
    args.resolution ??
    (end - start <= 86400000
      ? 'minute'
      : end - start <= 2592000000
        ? 'hour'
        : 'day')
  if (!['minute', 'hour', 'day'].includes(resolution))
    throw new Error('Invalid resolution')
  return { start, end, resolution }
}
export function queryLedger(
  ledger: Ledger,
  args: any = {},
  coverage: any = {}
) {
  const { start, end, resolution } = boundaries(ledger, args)
  const sortBy = args.sortBy ?? 'totalBytes',
    limit = args.limit ?? 20,
    offset = args.offset ?? 0
  if (!['totalBytes', 'uploadBytes', 'downloadBytes'].includes(sortBy))
    throw new Error('Invalid sortBy')
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    !Number.isInteger(offset) ||
    offset < 0
  )
    throw new Error('Invalid pagination')
  for (const k of ['host', 'search'])
    if (
      args[k] != null &&
      (typeof args[k] !== 'string' || args[k].length > 512)
    )
      throw new Error('Invalid ' + k)
  const db = ledger.db,
    params = [start, end]
  const sums =
    'COALESCE(SUM(upload_bytes),0) AS uploadBytes,COALESCE(SUM(download_bytes),0) AS downloadBytes,COALESCE(SUM(upload_bytes+download_bytes),0) AS totalBytes,COALESCE(SUM(transactions),0) AS transactions'
  const where = 'minute_start_ms>=? AND minute_start_ms<?'
  const totals = db
    .prepare(
      `SELECT ${sums},COUNT(DISTINCT host_id) AS domains FROM traffic_minute_buckets WHERE ${where}`
    )
    .get(...params)
  const filter = " AND (? IS NULL OR host=?) AND (?='' OR instr(host,?)>0)"
  if (args.groupBy !== undefined && !['host', 'history'].includes(args.groupBy))
    throw new Error('Invalid groupBy')
  const host = args.host?.toLowerCase() ?? null,
    search = args.search?.toLowerCase() ?? ''
  const filtered = [...params, host, host, search, search]
  const hostCount = Number(
    db
      .prepare(
        `SELECT COUNT(DISTINCT host_id) AS n FROM traffic_minute_buckets JOIN traffic_hosts ON id=host_id WHERE ${where}${filter}`
      )
      .get(...filtered)!.n
  )
  const hosts = db
    .prepare(
      `SELECT host,${sums},MIN(minute_start_ms) AS firstSeen,MAX(minute_start_ms) AS lastSeen FROM traffic_minute_buckets JOIN traffic_hosts ON id=host_id WHERE ${where}${filter} GROUP BY host_id ORDER BY ${sortBy} DESC,host ASC LIMIT ? OFFSET ?`
    )
    .all(...filtered, limit, offset)
    .map((row: any) => {
      const routes = db
        .prepare(
          `SELECT route,${sums} FROM traffic_minute_buckets WHERE host_id=(SELECT id FROM traffic_hosts WHERE host=?) AND ${where} GROUP BY route ORDER BY totalBytes DESC,route`
        )
        .all(row.host, ...params)
      return {
        ...row,
        share: Number(totals!.totalBytes)
          ? (row.totalBytes / Number(totals!.totalBytes)) * 100
          : 0,
        routes,
        lastRoute: routes.length === 1 ? routes[0].route : 'multiple',
      }
    })
  const width = { minute: 60000, hour: 3600000, day: 86400000 }[resolution]
  const trends = db
    .prepare(
      `SELECT (minute_start_ms / CAST(? AS INTEGER))*? / 1000 AS t,SUM(upload_bytes) AS up,SUM(download_bytes) AS down,SUM(transactions) AS req FROM traffic_minute_buckets JOIN traffic_hosts ON id=host_id WHERE ${where} AND (? IS NULL OR host=?) GROUP BY (minute_start_ms / CAST(? AS INTEGER)) ORDER BY t`
    )
    .all(width, width, ...params, host, host, width)
  const routes = db
    .prepare(
      `SELECT route,${sums} FROM traffic_minute_buckets WHERE ${where} GROUP BY route ORDER BY totalBytes DESC,route`
    )
    .all(...params)
  const events = db
    .prepare(
      'SELECT event,SUM(count) AS count FROM traffic_event_minutes WHERE minute_start_ms>=? AND minute_start_ms<? GROUP BY event'
    )
    .all(start, end)
  return {
    events,
    range:
      args.range ??
      (args.markId !== undefined
        ? 'meter'
        : args.durationMs !== undefined
          ? 'duration'
          : args.fromMs !== undefined || args.toMs !== undefined
            ? 'custom'
            : 'all'),
    start,
    end,
    fromMs: start,
    toMs: end,
    totals,
    resolution,
    trends,
    hosts,
    hostCount,
    routes,
    precision: 'minute',
    coverage: {
      ...coverage,
      limitations:
        'Permanent history has minute precision. Only included proxy traffic is measured; CONNECT is one transaction. No automatic expiration.',
    },
  }
}
