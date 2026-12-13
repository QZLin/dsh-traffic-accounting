/**
 * dsh-traffic-accounting, browser half.
 *
 * A persistent traffic accounting panel with cumulative totals, destinations and optional egress
 * controls. Every reported number comes from
 * the host's `/traffic-accounting/api/state`, which is the process that actually routes and counts.
 *
 * Delivered as a hand-written bundle (the loader contract is the `__ModuleLoader__.load` wrapper and
 * a CommonJS `module.exports`), preserved by the TypeScript compiler.
 *
 * @module dsh-traffic-accounting/client
 */

interface ModuleLoader {
  load(entry: { id: string; factory: (require: (specifier: string) => any) => any }): void
}

interface Window { __ModuleLoader__: ModuleLoader }

window.__ModuleLoader__.load({
  id: 'dsh-traffic-accounting',
  factory: (require) => {
    const module: { exports: { name?: string; inject?: string[]; apply?: (ctx: any) => void } } = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'traffic-accounting'

    const zh = () => typeof navigator === 'undefined' || navigator.language.startsWith('zh')
    const text = (en, cn) => zh() ? cn : en
    const bytes = value => {
      let n = Number(value) || 0, unit = 0
      while (n >= 1024 && unit < 4) { n /= 1024; unit++ }
      return n.toFixed(unit ? 2 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit]
    }
    const section = { padding: 16, border: '1px solid var(--dsw-alias-border-l2, #8884)', borderRadius: 8, marginBottom: 16 }
    function TrafficPanel() {
      const [view, setView] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [range, setRange] = React.useState('today')
      const [resolution, setResolution] = React.useState('minute')
      const [sortBy, setSort] = React.useState('totalBytes')
      const [search, setSearch] = React.useState('')
      const [offset, setOffset] = React.useState(0)
      const [report, setReport] = React.useState(null)
      const api = async (action, body?) => {
        const response = await fetch('/traffic-accounting/api/' + action, body === undefined ? {} : {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-traffic-accounting-token': view?.token ?? '' }, body: JSON.stringify(body),
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || 'Request failed')
        return result
      }
      React.useEffect(() => {
        let alive = true
        const poll = async () => {
          try {
            const result = await api('state')
            if (alive) { setView(result); setDraft(previous => previous ?? { proxy: { enabled: result.proxy.enabled, upstream: result.proxy.upstream }, exclude: result.exclude.join('\n') }) }
          } catch (e) { if (alive) setError(e.message) }
        }
        void poll()
        const timer = setInterval(poll, 2000)
        return () => { alive = false; clearInterval(timer) }
      }, [])
      React.useEffect(() => {
        let alive = true
        const poll = async () => {
          try {
            const result = await api('report?' + new URLSearchParams({ range, resolution, sortBy, search, offset: String(offset), limit: '20' }))
            if (alive) setReport(result)
          } catch (e) { if (alive) setError(e.message) }
        }
        void poll(); const timer = setInterval(poll, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [range, resolution, sortBy, search, offset])
      const run = async (action, body) => {
        setBusy(true); setError('')
        try { const result = await api(action, body); setView(result); if (action === 'config') setDraft({ proxy: { enabled: result.proxy.enabled, upstream: result.proxy.upstream }, exclude: result.exclude.join('\n') }) }
        catch (e) { setError(e.message) } finally { setBusy(false) }
      }
      if (!view || !draft) return h('div', { style: section }, error || text('Loading traffic statistics…', '正在加载流量统计…'))
      const button = (label, onClick, disabled = busy) => h('button', { type: 'button', onClick, disabled, style: { margin: 4, padding: '6px 12px' } }, label)
      const select = (value, onChange, options) => h('select', { value, onChange: event => onChange(event.target.value), style: { margin: 4 } }, options.map(([key, label]) => h('option', { key, value: key }, label)))
      const cards = [
        [text('Download', '累计下载'), bytes(view.stats.totals.down)],
        [text('Upload', '累计上传'), bytes(view.stats.totals.up)],
        [text('Total', '总流量'), bytes(view.stats.totals.up + view.stats.totals.down)],
        [text('Download speed', '下载速度'), bytes(view.stats.rate.down) + '/s'],
        [text('Upload speed', '上传速度'), bytes(view.stats.rate.up) + '/s'],
      ]
      const trends = report?.trends ?? []
      const max = Math.max(1, ...trends.map(row => Math.max(row.up, row.down)))
      const points = key => trends.map((row, i) => `${i * 600 / Math.max(1, trends.length - 1)},${100 - row[key] * 95 / max}`).join(' ')
      return h('div', { style: { padding: 16, maxWidth: 1200, margin: 'auto', color: 'inherit' } },
        error && h('p', { role: 'alert', style: { color: '#e65b5b' } }, error),
        h('section', { style: section },
          h('h2', null, text('Proxy', '代理')),
          h('label', null, h('input', { type: 'checkbox', role: 'switch', checked: draft.proxy.enabled, onChange: event => setDraft({ ...draft, proxy: { ...draft.proxy, enabled: event.target.checked } }) }), text(' Enable proxy', ' 启用代理')),
          h('label', { style: { display: 'block', marginTop: 8 } }, text('Upstream proxy address', '上游代理地址'), h('input', { type: 'text', value: draft.proxy.upstream, placeholder: 'socks5h://127.0.0.1:1080', onChange: event => setDraft({ ...draft, proxy: { ...draft.proxy, upstream: event.target.value } }), style: { width: '100%', boxSizing: 'border-box', marginTop: 4 } })),
          h('details', null, h('summary', null, text('Exclusion rules', '排除规则')), h('textarea', { 'aria-label': text('Exclusion rules, one per line', '排除规则，每行一条'), value: draft.exclude, rows: 6, onChange: event => setDraft({ ...draft, exclude: event.target.value }), style: { width: '100%', boxSizing: 'border-box' } }), h('p', null, text('Excluded destinations connect directly without accounting. CIDRs match IP literals only; no extra DNS lookup.', '排除目标直连且不计数。CIDR 仅匹配 IP 字面量，不额外查询 DNS。'))),
          button(text('Apply / Save', '应用 / 保存'), () => void run('config', { proxy: draft.proxy, exclude: draft.exclude.split('\n').map(value => value.trim()).filter(Boolean) })),
          button(text('Test saved connection', '测试已保存连接'), () => void run('probe', {})),
          h('p', { role: 'status' }, (view.proxy.enabled ? text('Enabled', '已启用') : text('Disabled', '已禁用')) + ' · ' + (view.health.ok ? text('Upstream reachable', '上游可达') : view.health.error) + ' · ' + text('TCP health check; authentication is verified by transfers.', 'TCP 健康检查；认证由实际传输验证。')),
        ),
        h('section', { style: section }, h('h2', null, text('Traffic', '流量')),
          h('div', { style: { display: 'flex', gap: 16, flexWrap: 'wrap' } }, cards.map(([label, value]) => h('div', { key: label, style: { flex: '1 1 140px' } }, h('small', null, label), h('div', { style: { fontSize: 24 } }, value)))),
          h('p', null, text('Statistics start: ', '统计开始：') + new Date(view.stats.startedAt).toLocaleString()),
          select(range, value => { setRange(value); setOffset(0) }, [['session', text('Session', '本次会话')], ['today', text('Today', '今天')], ['7d', text('Last 7 days', '最近7天')], ['30d', text('Last 30 days', '最近30天')], ['all', text('All time', '全部')]]),
          select(resolution, setResolution, [['second', text('Seconds (3 minutes)', '秒（3分钟）')], ['minute', text('Minutes (7 days)', '分钟（7天）')], ['hour', text('Hours (90 days)', '小时（90天）')], ['day', text('Days', '天')]]),
          h('p', null, text('Selected range: ', '所选范围：') + bytes(report?.totals.totalBytes)),
          trends.length ? h('svg', { viewBox: '0 0 600 110', role: 'img', 'aria-label': text('Upload and download bytes per bucket', '每个时间桶的上传下载字节数'), style: { width: '100%', maxHeight: 220 } }, h('polyline', { points: points('down'), stroke: '#35c78a', fill: 'none', strokeWidth: 2 }), h('polyline', { points: points('up'), stroke: '#f0a92b', fill: 'none', strokeWidth: 2 })) : h('p', null, text('No recorded buckets for this range.', '该范围没有已记录的时间桶。')),
          trends.length > 0 && h('p', null, new Date(trends[0].t * 1000).toLocaleString() + ' — ' + new Date(trends[trends.length - 1].t * 1000).toLocaleString() + ' · ↓ green / ↑ amber · ' + bytes(max) + '/bucket'),
          h('h3', null, text('Destination hosts', '目标主机')),
          h('input', { placeholder: text('Search hosts', '搜索主机'), 'aria-label': text('Search hosts', '搜索主机'), value: search, onChange: event => { setSearch(event.target.value); setOffset(0) } }),
          select(sortBy, value => { setSort(value); setOffset(0) }, [['totalBytes', text('Total', '总量')], ['downloadBytes', text('Download', '下载')], ['uploadBytes', text('Upload', '上传')]]),
          h('div', { style: { overflowX: 'auto' } }, h('table', { style: { width: '100%', textAlign: 'left' } },
            h('thead', null, h('tr', null, [text('Host', '主机'), '↓', '↑', text('Total', '总量'), text('Transactions', '事务'), text('First seen', '首次出现'), text('Last seen', '最后出现')].map(label => h('th', { key: label }, label)))),
            h('tbody', null, (report?.hosts ?? []).map(row => h('tr', { key: row.host }, [row.host, bytes(row.downloadBytes), bytes(row.uploadBytes), bytes(row.totalBytes), row.transactions, row.firstSeen ? new Date(row.firstSeen).toLocaleString() : '—', new Date(row.lastSeen).toLocaleString()].map((value, i) => h('td', { key: i }, value))))))),
          button(text('Previous', '上一页'), () => setOffset(Math.max(0, offset - 20)), offset === 0),
          button(text('Next', '下一页'), () => setOffset(offset + 20), offset + 20 >= (report?.hostCount ?? 0)),
          h('details', null, h('summary', null, text('Measured route and connection details', '已测量路由与连接详情')), h('pre', { style: { whiteSpace: 'pre-wrap' } }, JSON.stringify({ connections: view.stats.connections, routes: view.stats.byRoute }, null, 2))),
          h('p', null, text('Only included traffic passing through the proxy is measured. Excluded traffic and clients outside proxy coverage are unmeasured. CONNECT is one proxy transaction, not individual encrypted HTTP requests.', '仅计量经过代理的未排除流量。排除流量及代理覆盖外的客户端不计量。CONNECT 是一个代理事务，无法识别其中单独的加密 HTTP 请求。')),
          h('small', null, report?.coverage.limitations),
          button(text('Reset statistics', '重置统计'), () => { if (window.confirm(text('Permanently reset all traffic statistics and history?', '永久重置全部流量统计和历史？'))) void run('reset', {}) }),
        ),
      )
    }

    const PanelIcon = (props) => h('svg', {
      width: props.size || 18,
      height: props.size || 18,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      style: { opacity: props.active ? 1 : 0.82 },
    },
    h('rect', { x: 2.5, y: 4.5, width: 19, height: 15, rx: 2.5 }),
    h('path', { d: 'M6 15.5l3.2-3.6 2.6 2.3 3-4.2 3.2 4.4' }),
    )

    function apply(ctx) {
      // The sidebar entry and the panel it opens are one registration each: `main` is the page
      // (keyed by the same id the sidebar list addresses), `sidebar.panellist` is the row that
      // selects it.
      ctx.slots.inject('main', function* () {
        yield ctx.slots.register({ name: 'main', key: PANEL_ID }, TrafficPanel)
      })
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        label: () => '流量统计',
      }, PanelIcon))
    }

    exports.name = 'traffic-accounting'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
