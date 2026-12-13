/** Persistent byte-level traffic accounting and optional network egress for DeepSeek Harness. */

import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createProxyServer, createRecorder, isLoopbackHost, normalizeHost, parseAuthority } from './proxy.js'
import { DEFAULT_EXCLUSIONS, normalizeRules, isExcluded } from './exclusions.js'
import { QueryService } from './query-service.js'
import { Ledger } from './ledger.js'
import { Captures } from './capture.js'

import { acquireWriterLock, atomicWrite, migrateStorage, validateState } from './storage.js'
import { parseUpstream } from './upstream.js'

/** Cordis plugin name. */
export const name = 'traffic-accounting'

/**
 * Services this plugin contributes to: the HTTP surface it cannot work without.
 *
 * `tools` is deliberately *not* listed. A cordis `inject` entry is a hard requirement — a plugin
 * naming a service nobody provides waits forever, printing nothing (`registry.ts:105`,
 * `fiber.ts:611-620`). The tool is an extra, so it is registered through `ctx.inject(...)` instead,
 * which activates only once the registry exists.
 */
export const inject = ['webServer']

function maskUrl(value: string) {
  try {
    const url = new URL(value.includes('://') ? value : 'http://' + value)
    if (url.username) url.username = '***'
    if (url.password) url.password = '***'
    return url.href
  } catch { return '' }
}

export interface PluginConfig {
  proxy: { enabled: boolean; upstream: string }
  exclude: string[]
  /** Register read-only agent tools at startup; disabled by default. */
  enableTools?: boolean
}
const DEFAULTS: PluginConfig = {
  proxy: { enabled: false, upstream: '' },
  exclude: DEFAULT_EXCLUSIONS,
}

/**
 * Open a TCP connection and report whether it succeeded, without keeping it.
 * @param host - target host.
 * @param port - target port.
 * @param timeoutMs - how long to wait.
 * @returns latency in milliseconds, or the failure reason.
 */
interface ProbeResult { ok: boolean; ms: number; error?: string }

async function probeTcp(host: string, port: number, timeoutMs = 1500) {
  const started = Date.now()
  return await new Promise<ProbeResult>((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout', ms: timeoutMs }))
    socket.once('connect', () => finish({ ok: true, ms: Date.now() - started }))
    socket.once('error', error => finish({ ok: false, error: (error as NodeJS.ErrnoException).code ?? error.message, ms: Date.now() - started }))
  })
}

/**
 * Human-readable byte size.
 * @param bytes - count of bytes.
 * @returns a short label such as `1.4 MB`.
 */
export function formatBytes(bytes: number) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size.toFixed(size >= 100 ? 0 : size >= 10 ? 1 : 2)} ${units[unit]}`
}

/**
 * Resolve one module from the profile that loaded this plugin.
 *
 * A plugin installed as a link inside the profile resolves its own bare imports from its source
 * directory, which is not where the harness's packages live. Resolving from the loader's base
 * directory instead finds the profile's `node_modules` and, one level up, the hoisted harness
 * packages — the same files the running process already loaded.
 * @param baseDir - the cordis loader's base directory.
 * @param specifier - the bare specifier to resolve.
 * @returns the imported namespace, or undefined when it cannot be resolved.
 */
async function importFromProfile(baseDir, specifier) {
  const candidates = [baseDir, path.join(os.homedir(), '.dsh', 'profiles')].filter(candidate => typeof candidate === 'string' && candidate !== '')
  for (const dir of candidates) {
    try {
      const require = createRequire(path.join(dir, 'noop.cjs'))
      const resolved = require.resolve(specifier)
      return await import(pathToFileURL(resolved).href)
    } catch {
      // Try the next candidate: a profile directory that does not hoist this package is normal.
    }
  }
  return undefined
}

/**
 * Mount the plugin.
 * @param ctx - the cordis context.
 * @param config - optional row configuration from `cordis.patch.yml`.
 */
export async function apply(ctx: any, config: Partial<PluginConfig> = {}) {
  if (config.enableTools !== undefined && typeof config.enableTools !== 'boolean') throw new Error('enableTools must be boolean')
  const enableTools = config.enableTools === true
  const log = (message) => {
    try {
      ctx.logger?.info?.(`[traffic-accounting] ${message}`)
    } catch {
      // A logger that throws must not break routing.
    }
  }
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[traffic-accounting] ${message}`)
    } catch {
      // Same.
    }
  }

  // `baseDir` is a cordis service, not a plain field: reading it without
  // `inject` throws. It only seeds module resolution, and `importFromProfile`
  // carries its own fallbacks, so a guarded read plus cwd is enough here.
  let baseDir = process.cwd()
  try {
    const candidate = ctx.baseDir
    if (typeof candidate === 'string' && candidate !== '') baseDir = candidate
  } catch {
    // Not injected: fall back to cwd, then to the profile-level resolution base.
  }
  const storageDir = path.join(os.homedir(), '.dsh', 'storages', 'traffic-accounting')
  const releaseWriter = acquireWriterLock(storageDir)
  let openedQueries: QueryService | undefined
  let openedLedger: Ledger | undefined
  let openedCaptures: Captures | undefined
  let closePlugin: (() => Promise<void>) | undefined
  try {
  migrateStorage(storageDir, path.join(os.homedir(), '.dsh', 'storages', 'clash-verge'), log, warn)
  const stateFile = path.join(storageDir, 'state.json')

  const loadState = () => {
    let stored = {}
    try {
      if (existsSync(stateFile)) {
        const data = JSON.parse(readFileSync(stateFile, 'utf8'))
        validateState(data)
        stored = data
      }
    } catch (error) {
      warn('Ignoring unreadable state file; check JSON schema and storage permissions.')
    }
    const merged: any = { ...DEFAULTS, ...config, ...stored }
    // Legacy direct accounting had no upstream; migrate it to disabled, retaining statistics.
    const legacy: any = stored
    merged.proxy = { ...DEFAULTS.proxy, ...config.proxy, ...(legacy.proxy ?? {}) }
    if (!legacy.proxy && legacy.mode) {
      merged.proxy = { enabled: ['external', 'global'].includes(legacy.mode), upstream: legacy.upstream ?? '' }
    }
    validateState(merged)
    merged.exclude = normalizeRules(merged.exclude)
    if (merged.proxy.upstream && !parseUpstream(merged.proxy.upstream)) throw new Error('invalid upstream')
    if (merged.proxy.enabled && !merged.proxy.upstream) merged.proxy.enabled = false
    return { proxy: merged.proxy, exclude: merged.exclude } as PluginConfig
  }
  const state = loadState()
  const persist = () => atomicWrite(stateFile, JSON.stringify(state, null, 2) + '\n')
  persist()
  const ledger = openedLedger = new Ledger(path.join(storageDir, 'traffic.sqlite'))
  const captures = openedCaptures = new Captures(storageDir)
  const queries = openedQueries = new QueryService(ledger.file)
  const recorder = createRecorder(undefined, event => { ledger.record(event); captures.record(event) })
  const health = { ok: false, checkedAt: 0, latencyMs: 0, error: 'not probed yet' }
  const fallback = { count: 0, lastAt: 0, lastHost: '' }
  const blocked = { count: 0, lastAt: 0, lastHost: '' }
  let statisticsTimer
  let flushRunning=false, stopFlushing=false
  const flushRuntime=async()=>{
    if(flushRunning||stopFlushing)return
    flushRunning=true
    try {
      for(const database of [ledger,...captures.pendingLedgers()]){
        while(!stopFlushing&&database.pending.size){database.flush(2000);if(database.error)break;await new Promise<void>(resolve=>setImmediate(resolve))}
      }
    } finally {flushRunning=false}
  }
  const onExit = () => {try {captures.close()}catch(e){warn('Cannot close capture: '+e.message)};try{ledger.close()}catch(e){warn('Cannot commit traffic on exit: '+e.message)}}
  const statistics = {
    flush: (_force = false) => ledger.flush(),
    start() { process.on('exit',onExit); statisticsTimer = setInterval(() => { void flushRuntime() }, 1000); statisticsTimer.unref?.() },
    async close() { stopFlushing=true; process.removeListener('exit',onExit); clearInterval(statisticsTimer); try { await captures.closeAsync() } finally { try {await queries.close()}finally{ledger.close()} } },
  }
  /**
   * Per-process secret the panel echoes back on every mutation.
   *
   * `ctx.webServer` adds no authentication of its own (`packages/host/webserver/README.md:130`:
   * "No server-wide authentication or origin policy"), so this route has to guard itself. The token
   * is the second half of that: without CORS headers a cross-site page can *send* a request but
   * cannot *read* a response, so it can never learn the token it would need to mutate anything.
   */
  const apiToken = randomUUID()
  /** Extra hosts, besides loopback, allowed to talk to this API (see `TRAFFIC_ACCOUNTING_TRUSTED_HOSTS`). */
  const trustedHosts = new Set(
    String(process.env.TRAFFIC_ACCOUNTING_TRUSTED_HOSTS ?? process.env.CLASH_VERGE_TRUSTED_HOSTS ?? '')
      .split(',')
      .map(entry => normalizeHost(entry))
      .filter(entry => entry !== ''),
  )
  let proxyPort = 0
  let disposedPolicy = undefined
  let policyModule = undefined

  const currentUpstream = () => parseUpstream(state.proxy.upstream)
  const routeFor = (host: string) => {
    if (!state.proxy.enabled || isExcluded(host, state.exclude)) return 'bypass'
    return 'upstream'
  }

  let timer: ReturnType<typeof setInterval> | undefined
  const server = createProxyServer({
    recorder,
    route: routeFor,
    mode: () => 'enabled',
    upstream: currentUpstream,
    onUpstreamFailure: (reason) => {
      health.ok = false
      health.error = reason
      warn(`upstream marked unreachable: ${reason}`)
    },
    log: warn,
  })

  let closed = false
  closePlugin = async () => {
    if (closed) return
    closed = true
    clearInterval(timer)
    const stopped = new Promise(resolve => server.close(() => resolve(undefined)))
    await server.destroyProxyConnections()
    try {
      if (disposedPolicy !== undefined) await disposedPolicy()
    } catch (error) {
      warn(`disposing the proxy policy failed: ${error.message}`)
    }
    try {
      await stopped
      await statistics.close()
    } finally {
      process.removeListener('exit', releaseWriter)
      releaseWriter()
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  proxyPort = (server.address() as net.AddressInfo).port
  log(`local proxy listening on 127.0.0.1:${proxyPort}`)

  const probe = async () => {
    const upstream = currentUpstream()
    if (upstream === undefined) {
      health.ok = false
      health.error = 'no upstream configured'
      health.checkedAt = Date.now()
      return health
    }
    const result = await probeTcp(upstream.host, upstream.port, 1500)
    health.ok = result.ok
    health.checkedAt = Date.now()
    health.latencyMs = result.ms
    health.error = result.ok ? '' : String(result.error ?? 'unreachable')
    return health
  }

  // The stock environment policy unconditionally excludes loopback. A single local-proxy
  // dispatcher allows editable exclusions without layering a second dispatcher installation.
  policyModule = await importFromProfile(baseDir, 'undici') ?? await import('undici')
  if (!policyModule) throw new Error('Undici is required for proxy coverage')
  const syncPolicy = async () => {
    // Restoration happens synchronously inside the disposer; draining never blocks a setting change.
    if (disposedPolicy) {
      const dispose = disposedPolicy
      disposedPolicy = undefined
      void dispose().catch(error => warn(`dispatcher drain failed: ${error.message}`))
    }
    if (!state.proxy.enabled) return
    const proxyUrl = `http://127.0.0.1:${proxyPort}`
    const previousDispatcher = policyModule.getGlobalDispatcher()
    const agent = new policyModule.ProxyAgent(proxyUrl)
    const names = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY']
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]))
    // An empty NO_PROXY is intentional: exact/suffix/CIDR semantics differ among clients.
    // Every destination reaches the independent local exclusion boundary, including loopback.
    for (const name of names) process.env[name] = name.toLowerCase() === 'no_proxy' ? '' : name === 'NODE_USE_ENV_PROXY' ? '1' : proxyUrl
    policyModule.setGlobalDispatcher(agent)
    disposedPolicy = async () => {
      policyModule.setGlobalDispatcher(previousDispatcher)
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) Reflect.deleteProperty(process.env, name)
        else process.env[name] = value
      }
      await agent.close()
    }
  }

  let switching = Promise.resolve()
  const coverage = {
    accounted: 'Included traffic observed by the local proxy only; CONNECT counts as one transaction.',
    excluded: 'Direct traffic is unmeasured and absent from all counters.',
    outside: 'Clients ignoring proxy settings and dispatcher bypasses are unmeasured.',
    dns: 'Host rules match requested names; CIDRs match IP literals without extra DNS lookups.',
  }
  const snapshot = async () => {
    const summary = await queries.call('summary')
    const live = recorder.snapshot({ history: 180, top: 0 })
    return {
      ok: true,
      proxy: { enabled: state.proxy.enabled, upstream: maskUrl(state.proxy.upstream),
        url: `http://127.0.0.1:${proxyPort}`, port: proxyPort,
        installed: state.proxy.enabled && policyModule !== undefined,
        envOnly: state.proxy.enabled && policyModule === undefined },
      exclude: state.exclude, persistence: ledger.status(), capture: captures.status(), meters: ledger.meters(), health: { ...health }, coverage,
      token: apiToken, stats: { ...live, ...summary, connections: {live:live.connections.live,total:summary.connections} }, serverTime: Date.now(),
    }
  }
  const report = async (args = {}) => {
    const result = await queries.call('report', args)
    result.coverage = { ...coverage, ...result.coverage }
    return result
  }

  const json = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }

  const readBody = async (req, limit = 64 * 1024) => {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw new Error('request body too large')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch { throw new Error('invalid JSON request body') }
  }

  /**
   * Whether a request may touch this API at all.
   *
   * Three facts, each of which a cross-site page cannot fake:
   * - `sec-fetch-site` is set by the browser itself; anything but same-origin is refused.
   * - `host` must name this machine (loopback) or a host listed in `TRAFFIC_ACCOUNTING_TRUSTED_HOSTS`.
   *   This is what stops DNS rebinding: `evil.example` resolving to 127.0.0.1 still sends
   *   `Host: evil.example`, so every "same-origin" test downstream would otherwise pass.
   * - `origin`, when present, must be the origin the request is addressed to.
   * @param req - the incoming request.
   * @returns true when the request may be answered.
   */
  const isTrustedRequest = (req) => {
    const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
    if (site !== '' && site !== 'same-origin' && site !== 'none') return false
    const hostHeader = String(req.headers.host ?? '')
    const host = parseAuthority(hostHeader, 80).host
    if (host === '') return false
    if (!isLoopbackHost(host) && !trustedHosts.has(host)) return false
    const origin = String(req.headers.origin ?? '')
    if (origin !== '') {
      try {
        if (new URL(origin).host.toLowerCase() !== hostHeader.toLowerCase()) return false
      } catch {
        return false
      }
    }
    return true
  }

  /**
   * The panel's authenticated settings and accounting API.
   * @param req - the incoming request.
   * @param res - the response to fill.
   */
  const handleApi = async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    const action = pathname.slice('/traffic-accounting/api'.length).replace(/^\/+/, '').replace(/\/+$/, '')
    if (!isTrustedRequest(req)) {
      json(res, 403, { ok: false, error: 'this API only answers same-origin requests from this machine' })
      return
    }
    try {
      if (req.method === 'POST' || req.method === 'DELETE') {
        // A cross-site HTML form can only produce a "simple" content type, and any other type from a
        // cross-site page needs a preflight this route never grants. The token then closes the rest.
        const type = String(req.headers['content-type'] ?? '').toLowerCase()
        if (!type.startsWith('application/json')) {
          json(res, 415, { ok: false, error: 'content-type must be application/json' })
          return
        }
        if (String(req.headers['x-traffic-accounting-token'] ?? '') !== apiToken) {
          json(res, 403, { ok: false, error: 'missing or stale panel token; reload the panel' })
          return
        }
      }
      if (req.method === 'GET' && (action === 'state' || action === '')) {
        json(res, 200, await snapshot())
        return
      }
      if (req.method === 'GET' && ['report', 'hosts', 'history'].includes(action)) {
        const args: any = Object.fromEntries(new URL(req.url, 'http://x').searchParams)
        if (args.limit !== undefined) args.limit = Number(args.limit)
        for (const key of ['offset','fromMs','toMs','durationMs','markId','timezoneOffset']) if (args[key] !== undefined) args[key] = Number(args[key])
        args.groupBy = action === 'report' ? args.groupBy : action === 'hosts' ? 'host' : 'history'
        json(res, 200, await report(args))
        return
      }
      if (req.method === 'GET' && action === 'exports') { json(res,200,{exports:captures.exports()}); return }
      if (req.method === 'GET' && action === 'capture/status') { json(res,200,captures.status()); return }
      if (req.method === 'GET' && /^exports\/[^/]+\/download$/.test(action)) {
        const id=action.split('/')[1]; const file=captures.exportPath(id)
        if(!captures.exports().some(e=>e.id===id))throw new Error('Unknown export')
        res.writeHead(200,{'content-type':'text/csv; charset=utf-8','content-disposition':`attachment; filename="${id}.csv"`})
        createReadStream(file).on('error',()=>res.destroy?.()).pipe(res); return
      }
      if (req.method === 'DELETE' && action.startsWith('exports/')) { captures.deleteExport(action.slice(8)); json(res,200,await snapshot()); return }
      if (req.method === 'POST' && action.startsWith('capture/')) {
        const body=await readBody(req)
        if(!body||Array.isArray(body)||typeof body!=='object'||Object.keys(body).some(k=>!['id'].includes(k)))throw new Error('Invalid capture arguments')
        if(['capture/start','capture/stop'].includes(action)&&Object.keys(body).length)throw new Error('Capture start/stop take no arguments')
        if(action==='capture/start')captures.start()
        else if(action==='capture/stop')await captures.stop()
        else if(action==='capture/recover')await captures.recover(body.id)
        else if(action==='capture/discard')captures.discard(body.id)
        else throw new Error('Unknown capture action')
        json(res,200,await snapshot()); return
      }
      if(req.method==='POST' && action==='export') {
        const body=await readBody(req); const {kind,...args}=body
        await captures.permanent(ledger,args,kind??'hosts'); json(res,200,await snapshot()); return
      }
      if (req.method === 'GET' && action === 'meters') { json(res,200,{meters:ledger.meters()}); return }
      if (req.method === 'POST' && action === 'meters') { ledger.meter(await readBody(req)); json(res,200,await snapshot()); return }
      if (req.method === 'DELETE' && /^meters\/\d+$/.test(action)) { ledger.deleteMeter(Number(action.split('/')[1])); json(res,200,await snapshot()); return }
      if (req.method === 'POST' && action === 'config') {
        const body = await readBody(req)
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['proxy', 'exclude'].includes(key))) throw new Error('invalid configuration fields')
        const next = { proxy: { ...state.proxy }, exclude: [...state.exclude] }
        if (body.proxy !== undefined) {
          if (!body.proxy || typeof body.proxy !== 'object' || Array.isArray(body.proxy)) throw new Error('proxy must be an object')
          if (Object.keys(body.proxy).some(key => !['enabled', 'upstream'].includes(key))) throw new Error('invalid proxy fields')
          if (body.proxy.enabled !== undefined && typeof body.proxy.enabled !== 'boolean') throw new Error('enabled must be boolean')
          if (body.proxy.upstream !== undefined) {
            if (typeof body.proxy.upstream !== 'string') throw new Error('upstream must be a string')
            const value = body.proxy.upstream.trim()
            if (value !== maskUrl(state.proxy.upstream)) next.proxy.upstream = value
          }
          if (body.proxy.enabled !== undefined) next.proxy.enabled = body.proxy.enabled
        }
        if (body.exclude !== undefined) next.exclude = normalizeRules(body.exclude)
        if (next.proxy.upstream && !parseUpstream(next.proxy.upstream)) throw new Error('upstream must use HTTP, HTTPS, SOCKS5, SOCKS5H or Trojan')
        if (next.proxy.enabled && !parseUpstream(next.proxy.upstream)) throw new Error('an upstream is required when enabled')
        const run = switching.then(async () => {
          const changed = state.proxy.enabled !== next.proxy.enabled || state.proxy.upstream !== next.proxy.upstream || JSON.stringify(state.exclude) !== JSON.stringify(next.exclude)
          Object.assign(state, next)
          persist()
          if (changed) await syncPolicy()
          await probe()
        })
        switching = run.catch(() => {})
        await run
        json(res, 200, await snapshot())
        return
      }
      if (req.method === 'POST' && action === 'reset') {
        ledger.clear()
        recorder.reset()
        fallback.count = 0
        fallback.lastAt = 0
        fallback.lastHost = ''
        blocked.count = 0
        blocked.lastAt = 0
        blocked.lastHost = ''
        statistics.flush(true)
        json(res, 200, await snapshot())
        return
      }
      if (req.method === 'POST' && action === 'probe') {
        await probe()
        json(res, 200, await snapshot())
        return
      }
      json(res, 404, { ok: false, error: `unknown endpoint: ${req.method} ${pathname}` })
    } catch (error) {
      warn(`api ${req.method} ${pathname} failed: ${error.message}`)
      json(res, 400, { ok: false, error: error.message })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/traffic-accounting/api', handler: handleApi }), 'traffic-accounting: api route')
  const tools = ['traffic_status', 'traffic_report', 'traffic_hosts', 'traffic_history', 'traffic_meters'].map(toolName => ({
    name: toolName,
    description: 'Read persistent traffic measurements. Excluded and uncovered traffic is unmeasured. This tool never changes settings.',
    parameters: { type: 'object', additionalProperties: false, properties: ['traffic_status','traffic_meters'].includes(toolName) ? {} : {
      range: { type: 'string', enum: ['today', 'yesterday', '1h', '6h', '24h', '7d', '30d', 'all'] },
      fromMs: { type: 'integer' }, toMs: { type: 'integer' }, durationMs: { type: 'integer' }, markId: { type: 'integer' }, search: { type: 'string' }, offset: { type: 'integer' },
      groupBy: { type: 'string', enum: ['host', 'history'] },
      sortBy: { type: 'string', enum: ['totalBytes', 'uploadBytes', 'downloadBytes'] },
      limit: { type: 'integer', minimum: 1, maximum: 1000 }, host: { type: ['string', 'null'] },
      timeZone: { type: 'string' },
      resolution: { type: 'string', enum: ['minute', 'hour', 'day'] },
    } },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: any = {}) {
      if (toolName === 'traffic_meters') { if(Object.keys(args).length)throw new Error('traffic_meters takes no arguments'); return {meters:ledger.meters()} }
      if (toolName === 'traffic_status') {
        if (Object.keys(args).length) throw new Error('traffic_status takes no arguments')
        const view = await snapshot()
        return { proxy: view.proxy, health: view.health, coverage, rate: view.stats.rate,
          totals: view.stats.totals, startedAt: view.stats.startedAt, persistence: view.persistence, capture: view.capture }
      }
      return report({ ...args, groupBy: toolName === 'traffic_hosts' ? 'host' : toolName === 'traffic_history' ? 'history' : args.groupBy })
    },
  }))
  if (enableTools && typeof ctx.inject === 'function') ctx.inject(['tools'], scoped => {
    for (const tool of tools) scoped.effect(() => scoped.tools.register(tool), `traffic-accounting: ${tool.name}`)
  })
  timer = setInterval(() => { void probe() }, 15_000)
  timer.unref?.()
  statistics.start()
  // Register after the final statistics flush listener: retain ownership through exit persistence.
  process.on('exit', releaseWriter)

  // Returned as an async disposer so the loader awaits it: cordis awaits async disposers
  // (`fiber.ts:69-73`, `:675-686`), and returning `undefined` around a floating promise would let
  // unloading finish before the policy is restored and the listener is closed.
  ctx.effect(() => closePlugin, 'traffic-accounting: teardown')


  if (state.proxy.enabled) {
    await probe()
    await syncPolicy()
  }
  } catch (error) {
    if (closePlugin) await closePlugin()
    else { try {await openedQueries?.close();openedCaptures?.close()}finally{try{openedLedger?.close()}finally{releaseWriter()}} }
    throw error
  }
}
