export function queryTraffic(stats: any, args: any = {}, coverage: any = {}) {
  const allowed = ['range', 'groupBy', 'sortBy', 'limit', 'host', 'offset', 'resolution', 'search']
  if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('unknown report argument')
  const range = args.range ?? 'all'
  if (!['session', 'today', '7d', '30d', 'all'].includes(range)) throw new Error('invalid range')
  const sortBy = args.sortBy ?? 'totalBytes'
  if (!['totalBytes', 'uploadBytes', 'downloadBytes'].includes(sortBy)) throw new Error('invalid sortBy')
  const limit = args.limit ?? 20, offset = args.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > 400 || !Number.isInteger(offset) || offset < 0) throw new Error('invalid pagination')
  if (args.host != null && typeof args.host !== 'string') throw new Error('invalid host')
  if (args.groupBy != null && !['host', 'history'].includes(args.groupBy)) throw new Error('invalid groupBy')
  const now = stats.now
  const today = new Date(now).setUTCHours(0, 0, 0, 0)
  const start = range === 'today' ? today : range === '7d' ? today - 6 * 86400000 : range === '30d' ? today - 29 * 86400000 : range === 'session' ? stats.sessionStartedAt : stats.startedAt
  const resolution = args.resolution ?? (range === 'session' ? 'second' : range === 'today' ? 'minute' : range === 'all' ? 'day' : 'hour')
  if (!['second', 'minute', 'hour', 'day'].includes(resolution)) throw new Error('invalid resolution')
  const rows = resolution === 'second' ? stats.buckets : stats.history?.[resolution] ?? []
  const bucketMs = { second: 1000, minute: 60000, hour: 3600000, day: 86400000 }[resolution]
  const trends = rows.filter(row => (range === 'all' ? row.t * 1000 + bucketMs > start : row.t * 1000 >= start) && row.t * 1000 <= now)
  const daily = (stats.history?.day ?? []).filter(row => row.t * 1000 >= start)
  const measured = range === 'all' ? stats.totals : range === 'session' ? stats.session.totals : daily.reduce((sum, row) => ({ up: sum.up + row.up, down: sum.down + row.down, req: sum.req + row.req }), { up: 0, down: 0, req: 0 })
  const hostRows = range === 'all' ? stats.hosts : range === 'session' ? stats.session.hosts : (stats.history?.hosts ?? []).filter(row => row.t * 1000 >= start)
  const hosts = new Map<string, any>()
  for (const row of hostRows) {
    const previous = hosts.get(row.host) ?? { host: row.host, up: 0, down: 0, req: 0, first: row.first, last: row.last, lastRoute: row.route ?? null }
    previous.up += row.up; previous.down += row.down; previous.req += row.req
    if (row.first !== undefined) previous.first = Math.min(previous.first ?? row.first, row.first)
    if (row.last >= previous.last && row.route !== undefined) previous.lastRoute = row.route
    previous.last = Math.max(previous.last, row.last)
    hosts.set(row.host, previous)
  }
  const listed = [...hosts.values()].filter(row => (args.host == null || row.host === args.host.toLowerCase()) && (!args.search || row.host.includes(String(args.search).toLowerCase()))).map(row => ({ host: row.host, uploadBytes: row.up, downloadBytes: row.down, totalBytes: row.up + row.down, transactions: row.req, firstSeen: row.first ?? null, lastSeen: row.last, lastRoute: row.lastRoute }))
  listed.sort((a, b) => b[sortBy] - a[sortBy] || a.host.localeCompare(b.host))
  return { range, start, end: now, totals: { uploadBytes: measured.up, downloadBytes: measured.down, totalBytes: measured.up + measured.down, transactions: measured.req }, resolution, trends, hosts: listed.slice(offset, offset + limit), hostCount: listed.length, coverage: { ...coverage, historyStartedAt: stats.history?.startedAt ?? null, limitations: 'Legacy totals have no reconstructed history. Calendar ranges use UTC days including today. Partial trend boundary buckets are omitted. Daily host history is bounded to 90 days and 12000 host-day entries. Host table is bounded; evicted hosts do not affect cumulative totals.' } }
}
