import { readFileSync } from 'node:fs'
import { atomicWrite } from './storage.js'

import { HOST_LIMIT, createRecorder } from './proxy.js'

export interface StatisticsEvent { count: number; lastAt: number; lastHost: string }
export interface StatisticsStoreOptions {
  file: string
  recorder: ReturnType<typeof createRecorder>
  fallback: StatisticsEvent
  blocked: StatisticsEvent
  warn: (message: string) => void
  intervalMs?: number
}

export function validateStatistics(data: any) {
  const validEvent = event => event !== null && typeof event === 'object'
    && Number.isInteger(event.count) && event.count >= 0
    && Number.isInteger(event.lastAt) && event.lastAt >= 0
    && typeof event.lastHost === 'string'

  if (data?.version !== 1 || !validEvent(data.fallback) || !validEvent(data.blocked)) throw new Error('invalid statistics file or unsupported version')
  createRecorder().restore(data.stats)
}

/** Durable statistics, separate from configuration. Writes replace the previous file atomically. */
export function createStatisticsStore({ file, recorder, fallback, blocked, warn, intervalMs = 5_000 }: StatisticsStoreOptions) {
  let savedRevision = recorder.revision
  let savedEvents = ''
  const events = () => JSON.stringify([fallback, blocked])
  let timer

  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    validateStatistics(data)
    recorder.restore(data.stats)
    for (const [target, source] of [[fallback, data.fallback], [blocked, data.blocked]]) {
      target.count = source.count
      target.lastAt = source.lastAt
      target.lastHost = source.lastHost
    }
    savedRevision = recorder.revision
  } catch (error) {
    if (error.code !== 'ENOENT') warn(`ignoring unreadable statistics file: ${error.message}`)
  }

  savedEvents = events()
  const flush = (force = false) => {
    if (!force && savedRevision === recorder.revision && savedEvents === events()) return
    try {
      // The UI's Top 20 would silently discard other hosts. Persist the entire bounded table.
      const { now, rate, connections, session, sessionStartedAt, ...stats } = recorder.snapshot({ top: HOST_LIMIT })
      atomicWrite(file, `${JSON.stringify({
        version: 1,
        stats: { ...stats, connections: { total: connections.total } },
        fallback: { ...fallback },
        blocked: { ...blocked },
      })}\n`)
      savedRevision = recorder.revision
      savedEvents = events()
    } catch (error) {
      warn(`cannot persist statistics: ${error.message}`)
    }
  }
  const onExit = () => flush()

  return {
    flush,
    start() {
      if (timer !== undefined) return
      timer = setInterval(() => flush(), intervalMs)
      timer.unref?.()
      process.on('exit', onExit)
    },
    close() {
      clearInterval(timer)
      timer = undefined
      process.removeListener('exit', onExit)
      flush()
    },
  }
}
