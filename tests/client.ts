/**
 * Browser-half test: load the hand-written bundle the way the client module loader does, check the
 * module contract, and render both registered components so a broken element tree fails here
 * instead of in the panel.
 *
 * Run: pnpm exec tsx tests/client.ts
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

/**
 * Locate React in the development dependencies, then fall back to DSH profiles.
 * The runtime bundle borrows React from the host and ships no copy of its own.
 * @returns a `require` rooted in that profile, or undefined when there is no such profile.
 */
function resolveProfileRequire() {
  const candidates = [process.cwd()]
  if (process.env.DSH_PROFILE_DIR) candidates.push(path.resolve(process.env.DSH_PROFILE_DIR))
  try {
    const root = path.join(os.homedir(), '.dsh', 'profiles')
    for (const name of fs.readdirSync(root)) candidates.push(path.join(root, name))
  } catch {
    // No profiles yet: the skip below says what to do about it.
  }
  for (const dir of candidates) {
    // Resolve rather than stat a path: pnpm hoists react to a shared node_modules above the
    // profile, so `dir/node_modules/react` usually does not exist even when requiring it works.
    const require = createRequire(path.join(dir, 'noop.cjs'))
    try {
      require.resolve('react')
      require.resolve('react-dom/server')
      return require
    } catch {
      // This profile has no renderer; try the next one.
    }
  }
  return undefined
}

const profileRequire = resolveProfileRequire()
if (profileRequire === undefined) {
  console.log('skip  no DSH profile with react found (set DSH_PROFILE_DIR, or install the plugin into a profile)')
  process.exit(0)
}

const React = profileRequire('react')
const { renderToStaticMarkup } = profileRequire('react-dom/server')

const loaded = []
Object.defineProperty(globalThis, "window", { configurable: true, value: {
  __ModuleLoader__: {
    load: (entry) => loaded.push(entry),
  },
} })

vm.runInThisContext(fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), { filename: 'client.js' })

assert.equal(loaded.length, 1, 'the bundle must register exactly one module')
const entry = loaded[0]
assert.equal(entry.id, 'dsh-traffic-accounting')
assert.equal(typeof entry.factory, 'function')

const module_ = entry.factory((specifier) => {
  if (specifier === 'react') return React
  throw new Error(`the bundle may only require platform modules, got "${specifier}"`)
})

assert.equal(module_.name, 'traffic-accounting')
assert.deepEqual(module_.inject, ['slots'])
assert.equal(typeof module_.apply, 'function')

// `slots.inject(name, factory)` runs the factory; a generator registers later, a plain call now.
const injected = []
const registered = []
const ctx = {
  slots: {
    inject(name, factory) {
      injected.push(name)
      const produced = factory()
      if (produced !== null && typeof produced === 'object' && typeof produced[Symbol.iterator] === 'function') {
        for (const _ of produced) { /* the registration already happened inside the yield */ }
      }
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  },
}

module_.apply(ctx)

assert.deepEqual(injected, ['main', 'sidebar.panellist'])
assert.equal(registered.length, 2)

const [panel, icon] = registered
assert.equal(panel.options.name, 'main')
assert.equal(panel.options.key, 'traffic-accounting', 'the panel key is what the sidebar row addresses')
assert.equal(typeof panel.component, 'function')

assert.equal(icon.options.name, 'sidebar.panellist')
assert.equal(icon.options.id, 'traffic-accounting')
assert.equal(icon.options.order, 30)
assert.equal(typeof icon.options.label, 'function')
assert.equal(typeof icon.options.label(), 'string')

// The icon is rendered by the sidebar with `{ size, active }`.
const iconMarkup = renderToStaticMarkup(React.createElement(icon.component, { size: 16, active: true }))
assert.match(iconMarkup, /^<svg/)
assert.match(iconMarkup, /width="16"/)

// Before its first poll returns, the panel renders a placeholder; that path must not throw.
const panelMarkup = renderToStaticMarkup(React.createElement(panel.component, {}))
assert.ok(panelMarkup.length > 0)
assert.match(panelMarkup, /正在加载流量统计|Loading traffic statistics/)

console.log('ok    bundle contract')
console.log('ok    slot registrations: main + sidebar.panellist')
console.log('ok    icon renders')
console.log('ok    panel renders before its first poll')

// Render the loaded statistics view with real React elements and seeded hook state.
// Legacy cumulative domain records must remain visible without historical buckets.
const data = {
  proxy: { enabled: false, upstream: '', url: 'http://127.0.0.1:10000' },
  health: { ok: false, error: 'not probed yet' }, exclude: [], token: 'test-token',
  stats: { startedAt: 1000, totals: { up: 100, down: 300, req: 4 }, rate: { up: 2, down: 4 },
    connections: { total: 4, live: 1 }, byRoute: { upstream: { up: 100, down: 300, req: 4 } },
    buckets: [{ t: 100, up: 10, down: 20 }, { t: 101, up: 2, down: 4 }] },
}
const reportData = {
  totals: { totalBytes: 400, uploadBytes: 100, downloadBytes: 300, transactions: 4 },
  hostCount: 2, trends: [], coverage: { limitations: 'Legacy history is unavailable.' },
  hosts: [
    { host: 'alpha.example.com', uploadBytes: 100, downloadBytes: 200, totalBytes: 300, transactions: 3, firstSeen: null, lastSeen: 2000, lastRoute: 'upstream' },
    { host: 'beta.example.com', uploadBytes: 0, downloadBytes: 100, totalBytes: 100, transactions: 1, firstSeen: 1000, lastSeen: 3000, lastRoute: 'upstream' },
  ],
}
let hookIndex = 0
const updates = []
let seededReport = reportData
const hookOverrides = new Map()
const loadedReact = {
  ...React,
  useState(initial) {
    const index = hookIndex++
    const value = hookOverrides.has(index) ? hookOverrides.get(index) : index === 0 ? data : index === 1 ? { proxy: { enabled: false, upstream: '' }, exclude: '' } : index === 9 ? seededReport : initial
    return [value, next => updates.push({ index, next })]
  },
  useEffect() {},
}
const seededModule = entry.factory(specifier => {
  assert.equal(specifier, 'react')
  return loadedReact
})
let loadedPanel
seededModule.apply({ slots: {
  inject(name, factory) { const value = factory(); if (value?.[Symbol.iterator]) for (const _ of value) {} },
  register(options, component) { if (options.name === 'main') loadedPanel = component; return () => {} },
} })
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
try {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'en' } })
  hookIndex = 0
  const analyticsMarkup = renderToStaticMarkup(React.createElement(loadedPanel))
  for (const label of ['Proxy settings', 'Saved meters', 'Temporary second-level capture', 'Exports and storage', 'Export hosts', 'Export minutes', 'Exact host filter', 'Range total', 'Download', 'Upload', 'Active connections', 'Recent 180 seconds throughput', 'Per-domain traffic statistics', 'Upload / download distribution', 'Measured route distribution', 'Route and connection details']) assert.ok(analyticsMarkup.includes(label), label)
  assert.ok(analyticsMarkup.includes('alpha.example.com'))
  assert.ok(analyticsMarkup.includes('beta.example.com'))
  assert.ok(analyticsMarkup.includes('75.0%'))
  assert.ok(analyticsMarkup.includes('25.0%'))
  assert.match(analyticsMarkup, /value="all" selected=""/)
  assert.match(analyticsMarkup, /aria-sort="descending"/)
  assert.ok(!analyticsMarkup.includes('Domain transfer details'))
  assert.ok(!analyticsMarkup.includes('CONNECT is one tunnel transaction; encrypted request details are unavailable.'))
  assert.match(analyticsMarkup, /Upstream/)
  assert.match(analyticsMarkup, /No measured buckets for this range/)
  assert.ok(!analyticsMarkup.includes('<nav>'), 'settings are a group rather than tabs')
  assert.ok(analyticsMarkup.indexOf('Proxy settings') < analyticsMarkup.indexOf('Per-domain traffic statistics'))
  assert.match(analyticsMarkup,/Shared domain traffic trend/)
  assert.match(analyticsMarkup,/Expand a domain to show its trend here/)
  assert.match(analyticsMarkup,/preserveAspectRatio="none"/)
  assert.match(analyticsMarkup,/height:260px/)
  assert.ok(!analyticsMarkup.includes('<pre>'), 'route details are presented as a table')

  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'zh-CN' } })
  hookIndex = 0
  const chineseMarkup = renderToStaticMarkup(React.createElement(loadedPanel))
  assert.match(chineseMarkup, /分域名流量统计/)
  assert.ok(!chineseMarkup.includes('域名流量明细'))
  assert.match(chineseMarkup, /范围总流量/)

  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'en' } })
  hookIndex = 0
  const tree = loadedPanel()
  const analytics = tree.props.children.find(child => child?.props?.rangeControl)
  analytics.props.searchControl.props.onChange({ target: { value: 'alpha.example' } })
  assert.deepEqual(updates.slice(-2), [{ index: 7, next: 'alpha.example' }, { index: 8, next: 0 }])
  analytics.props.onSort('downloadBytes')
  assert.deepEqual(updates.slice(-2), [{ index: 6, next: 'downloadBytes' }, { index: 8, next: 0 }])
  analytics.props.rangeControl.props.onChange({ target: { value: '7d' } })
  assert.deepEqual(updates.slice(-3), [{ index: 4, next: '7d' }, { index: 5, next: 'auto' }, { index: 8, next: 0 }])
  assert.equal(analytics.props.previous.props.disabled, true)
  assert.equal(analytics.props.next.props.disabled, true)

  const nodes = root => {
    const all = []
    const visit = node => {
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (!node || typeof node !== 'object') return
      all.push(node); visit(node.props?.children)
    }
    visit(root); return all
  }
  hookIndex = 30
  const unselected = analytics.type(analytics.props)
  const domainTable = nodes(unselected).find(node => node.props?.onExpand)
  domainTable.props.onExpand('alpha.example.com', true)
  assert.equal(updates.at(-1).next(null), 'alpha.example.com')
  hookOverrides.set(30, 'alpha.example.com')
  hookIndex = 30
  const selectedTree = analytics.type(analytics.props)
  const selectedTable = nodes(selectedTree).find(node => node.props?.onExpand)
  const sharedTrend = nodes(selectedTree).filter(node => node.props?.host === 'alpha.example.com')
  assert.equal(sharedTrend.length, 1, 'one shared chart tracks the expanded domain')
  assert.equal(selectedTable.props.expandedHost, 'alpha.example.com')
  const tableTree = selectedTable.type(selectedTable.props)
  const domainDetails = nodes(tableTree).filter(node => node.type === 'details')
  assert.deepEqual(domainDetails.map(node => node.props.open), [true, false])
  for (const details of domainDetails) {
    const content = details.props.children[1]
    assert.equal(content.type, 'div')
    assert.equal(content.props.style.height, 24)
    assert.equal(content.props.style.whiteSpace, 'nowrap')
    assert.equal(typeof content.props.children, 'string', 'expanded domain contains only one text line')
    assert.match(content.props.children, /shared chart above/)
  }
  assert.equal(nodes(tableTree).filter(node => node.props?.host).length, 0, 'no row contains its own trend chart')
  domainDetails[1].props.onToggle({ currentTarget: { open: true } })
  assert.equal(updates.at(-1).next('alpha.example.com'), 'beta.example.com')
  domainDetails[0].props.onToggle({ currentTarget: { open: false } })
  assert.equal(updates.at(-1).next('beta.example.com'), 'beta.example.com', 'closing the old row preserves the newly selected domain')
  selectedTable.props.onExpand('alpha.example.com', false)
  assert.equal(updates.at(-1).next('alpha.example.com'), null)
  hookOverrides.clear()

  seededReport = { ...reportData, hosts: [], hostCount: 0 }
  hookIndex = 0
  assert.match(renderToStaticMarkup(React.createElement(loadedPanel)), /Choose All time to see retained cumulative data/)
  console.log('ok    loaded analytics, cumulative domains, shares, route tables, localization and controls')
} finally {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
  else Reflect.deleteProperty(globalThis, 'navigator')
}

console.log('client: ok')
