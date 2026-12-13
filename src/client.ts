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
    const C = {
      text: 'var(--dsw-alias-label-primary, #e6e6e6)',
      text2: 'var(--dsw-alias-label-secondary, #a8a8a8)',
      text3: 'var(--dsw-alias-label-tertiary, #7a7a7a)',
      border: 'var(--dsw-alias-border-l2, #2f2f2f)',
      bg: 'var(--dsw-alias-bg-base, transparent)',
      card: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.03))',
      card2: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.06))',
      brand: 'var(--dsw-alias-state-business-primary, #4f8cff)',
      up: 'var(--dsw-alias-state-warn-primary, #f0a92b)',
      down: 'var(--dsw-alias-state-success-primary, #35c78a)',
      bad: 'var(--dsw-alias-state-error-primary, #ef5b5b)',
    }
    const section = { padding: '8px 10px', border: '1px solid ' + C.border, borderRadius: 10, background: C.card }
    const cardTitle = { fontSize: 12, fontWeight: 600, color: C.text2, margin: '0 0 12px' }
    const inputStyle = { background: C.card2, color: C.text, border: '1px solid ' + C.border, borderRadius: 6, padding: '6px 9px', fontSize: 12 }
    const timestamp = value => value ? new Date(value).toLocaleString() : '—'
    const routeLabel = route => route === 'upstream' ? text('Upstream', '上游代理') : route === 'direct' ? text('Direct (historical)', '历史直连') : route === 'blocked' ? text('Failed closed', '失败关闭') : route || '—'
    function Stat(props) {
      return h('div', { style: { ...section, flex: '1 1 150px', minWidth: 140 } },
        h('div', { style: { fontSize: 11, color: C.text3, marginBottom: 6 } }, props.label),
        h('div', { style: { fontSize: 17, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: props.color || C.text } }, props.value),
        props.hint && h('div', { style: { fontSize: 11, color: C.text3, marginTop: 6 } }, props.hint))
    }
    function Pill(props) {
      const color = props.bad ? C.bad : props.accent ? C.brand : C.text3
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, padding: '4px 9px', borderRadius: 999, border: '1px solid ' + color, color, background: C.card } },
        h('span', { style: { width: 6, height: 6, borderRadius: 3, background: color } }), props.children)
    }
    function SplitBar(props) {
      const rows = props.rows || []
      const total = props.total ?? rows.reduce((sum, row) => sum + row.value, 0)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } }, rows.map(row => {
        const share = total > 0 ? row.value / total : 0
        return h('div', { key: row.label },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12, marginBottom: 5 } },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.label }, row.label),
            h('span', { style: { color: C.text2, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } }, bytes(row.value) + ' · ' + (share * 100).toFixed(1) + '%')),
          h('div', { style: { height: 6, borderRadius: 3, background: C.card2, overflow: 'hidden' } },
            h('div', { style: { width: Math.min(100, share * 100) + '%', height: '100%', background: row.color || C.brand } })))
      }))
    }
    function Sparkline(props) {
      const [width,setWidth] = React.useState(600)
      const container = React.useRef(null)
      React.useEffect(()=>{
        const element=container.current
        if(!element)return
        const measure=()=>setWidth(Math.max(320,element.getBoundingClientRect().width))
        measure()
        if(typeof ResizeObserver==='undefined')return
        const observer=new ResizeObserver(measure)
        observer.observe(element)
        return ()=>observer.disconnect()
      },[])
      const buckets = props.buckets || []
      if (!buckets.length) return h('div', { ref:container,style: { minHeight:260,width:'100%',display:'flex',alignItems:'center',justifyContent:'center',fontSize:12,color:C.text3 } }, text('No measured buckets for this range.', '该范围没有已记录的时间桶。'))
      const measuredPeak = Math.max(0, ...buckets.map(row => Math.max(row.up, row.down)))
      const peak = Math.max(1, measuredPeak)
      const first = buckets[0].t, last = buckets[buckets.length - 1].t
      const x = t => 64 + (last === first ? 0.5 : (t - first) / (last - first)) * (width-76)
      const y = value => 224 - value / peak * 200
      // Historical gaps remain gaps; no zero buckets or even spacing are invented.
      const groups = []
      for (const row of buckets) {
        const group = groups[groups.length - 1]
        if (!group || row.t - group[group.length - 1].t > props.bucketSeconds) groups.push([row])
        else group.push(row)
      }
      const axisTime = t => new Date(t * 1000).toLocaleString(undefined, props.bucketSeconds >= 86400 ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit', ...(props.bucketSeconds === 1 ? { second: '2-digit' } : {}) })
      return h('div', {ref:container,style:{width:'100%',minWidth:0}},
        h('div', { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, fontSize: 11, color: C.text3, marginBottom: 8 } },
          h('span', null, text('Measured bytes per bucket', '每个时间桶的实测字节数')),
          h('span', null, h('span', { style: { color: C.down } }, '■ ' + text('Download', '下行')), h('span', { style: { color: C.up, marginLeft: 12 } }, '■ ' + text('Upload', '上行')), h('span', { style: { marginLeft: 12 } }, text('Peak ', '峰值 ') + bytes(measuredPeak) + (props.bucketSeconds === 1 ? '/s' : '/' + text('bucket', '桶'))))),
        h('svg', { viewBox: `0 0 ${width} 260`, preserveAspectRatio:'none', role: 'img', 'aria-label': props.label, style: { width: '100%', height: 260, display: 'block' } },
          [0, 0.5, 1].map(ratio => h('g', { key: ratio }, h('line', { x1: 64, y1: y(peak * ratio), x2: width-12, y2: y(peak * ratio), stroke: C.border, strokeWidth: 1, strokeDasharray: ratio ? '3 4' : undefined }), h('text', { x: 56, y: y(peak * ratio) + 3, fill: C.text3, fontSize: 9, textAnchor: 'end' }, bytes(peak * ratio)))),
          groups.map((group, i) => h('g', { key: i },
            h('polygon', { points: `${x(group[0].t)},224 ` + group.map(row => `${x(row.t)},${y(row.down)}`).join(' ') + ` ${x(group[group.length - 1].t)},224`, fill: C.down, opacity: 0.12 }),
            ['down', 'up'].map(key => group.length === 1 ? h('circle', { key, cx: x(group[0].t), cy: y(group[0][key]), r: 2, fill: key === 'down' ? C.down : C.up }) : h('polyline', { key, points: group.map(row => `${x(row.t)},${y(row[key])}`).join(' '), fill: 'none', stroke: key === 'down' ? C.down : C.up, strokeWidth: 1.5, vectorEffect: 'non-scaling-stroke' })))),
          h('text', { x: 64, y: 250, fill: C.text3, fontSize: 9 }, axisTime(first)),
          h('text', { x: width-12, y: 250, fill: C.text3, fontSize: 9, textAnchor: 'end' }, axisTime(last))),
      )
    }
    function HostTable(props) {
      const hosts = props.hosts || []
      if (!hosts.length) return h('p', { style: { color: C.text3, fontSize: 12 } }, props.search ? text('No matching domains.', '没有匹配的域名。') : text('No domain measurements in this range. Choose All time to see retained cumulative data.', '该范围暂无域名统计。选择“全部累计”可查看保留的累计数据。'))
      const head = { fontSize: 11, color: C.text3, padding: '8px 10px', textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 500 }
      const cell = { fontSize: 12, padding: '6px', borderTop: '1px solid ' + C.border, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
      return h('div', { style: { overflowX: 'auto' } }, h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
        h('caption', { style: { textAlign: 'left', fontSize: 11, color: C.text3, paddingBottom: 8 } }, text('Exact destination domains / IPs · select a domain to view details', '按实际目标域名 / IP 统计 · 展开域名查看详情')),
        h('thead', null, h('tr', null,
          h('th', { scope: 'col', style: { ...head, textAlign: 'left' } }, text('Domain / IP', '域名 / IP')),
          ...[['downloadBytes', text('Download', '下行')], ['uploadBytes', text('Upload', '上行')], ['totalBytes', text('Total traffic', '总流量')]].map(([key, label]) => h('th', { key, scope: 'col', 'aria-sort': props.sortBy === key ? 'descending' : 'none', style: head }, h('button', { type: 'button', onClick: () => props.onSort(key), style: { background: 'transparent', border: 0, color: props.sortBy === key ? C.brand : C.text3, cursor: 'pointer', padding: 0 } }, label + (props.sortBy === key ? ' ↓' : '')))),
          ...[text('Share', '流量占比'), text('Transactions / tunnels', '事务 / 隧道'), text('Routes', '路由'), text('First seen', '首次出现'), text('Last seen', '最近活动')].map(label => h('th', { key: label, scope: 'col', style: head }, label)))),
        h('tbody', null, hosts.map(host => {
          const share = host.share ?? (props.total > 0 ? host.totalBytes / props.total * 100 : 0)
          return h('tr', { key: host.host },
            h('td', { style: { ...cell, textAlign: 'left', minWidth: 180, whiteSpace: 'normal' } },
              h('details', {open:props.expandedHost===host.host,onToggle:event=>props.onExpand(host.host,event.currentTarget.open)}, h('summary', { style: { cursor: 'pointer', color: C.text, overflowWrap: 'anywhere' } }, host.host),
                h('div', { style: { ...section, marginTop: 6, minWidth: 200 } },
                  h('div', null, (host.routes ?? []).map(r => h('p', { key: r.route }, routeLabel(r.route) + ': ↓ ' + bytes(r.downloadBytes) + ' ↑ ' + bytes(r.uploadBytes) + ' · ' + r.transactions))),
                  h('div', { style: cardTitle }, text('Domain transfer details', '域名流量明细')),
                  h(SplitBar, { rows: [{ label: text('Download', '下行'), value: host.downloadBytes, color: C.down }, { label: text('Upload', '上行'), value: host.uploadBytes, color: C.up }] }),
                  h('p', { style: { color: C.text3, fontSize: 11 } }, text('Share of accounted traffic in selected range: ', '占所选范围已计量流量：') + share.toFixed(1) + '%'),
                  h('p', { style: { color: C.text3, fontSize: 11, whiteSpace: 'normal' } }, text('CONNECT is one tunnel transaction; encrypted request details are unavailable.', 'CONNECT 按一个隧道事务计数，无法获取其中加密请求的明细。'))))),
            h('td', { style: { ...cell, color: C.down } }, bytes(host.downloadBytes)),
            h('td', { style: { ...cell, color: C.up } }, bytes(host.uploadBytes)),
            h('td', { style: cell }, bytes(host.totalBytes)),
            h('td', { style: cell }, h('span', null, share.toFixed(1) + '%'), h('div', { style: { background: C.card2, height: 3, marginTop: 5, borderRadius: 2 } }, h('div', { style: { width: Math.min(100, share) + '%', background: C.brand, height: '100%' } }))),
            h('td', { style: cell }, String(host.transactions)),
            h('td', { style: cell }, h('span', { style: { fontSize: 10, padding: '2px 6px', borderRadius: 999, border: '1px solid ' + (host.lastRoute === 'upstream' ? C.brand : C.border), color: host.lastRoute === 'upstream' ? C.brand : C.text3 } }, (host.routes?.length ? host.routes.map(r=>routeLabel(r.route)).join(', ') : routeLabel(host.lastRoute)))),
            h('td', { style: { ...cell, color: C.text3, fontSize: 11 } }, timestamp(host.firstSeen)),
            h('td', { style: { ...cell, color: C.text3, fontSize: 11 } }, timestamp(host.lastSeen)))
        }))))
    }
    function HostTrend(props) {
      const [detail, setDetail] = React.useState(null)
      const [error,setError] = React.useState('')
      React.useEffect(() => {
        let alive=true
        setDetail(null);setError('')
        fetch('/traffic-accounting/api/history?' + props.query + '&host=' + encodeURIComponent(props.host))
          .then(async response=>{const result=await response.json();if(!response.ok)throw new Error(result.error||'Request failed');return result})
          .then(result=>{if(alive)setDetail(result)})
          .catch(error=>{if(alive)setError(error.message)})
        return ()=>{alive=false}
      }, [props.host,props.query])
      return detail ? h(Sparkline, { buckets: detail.trends, bucketSeconds: {minute:60,hour:3600,day:86400}[detail.resolution],label:text('Host traffic trend','域名流量趋势') }) : h('div',{role:error?'alert':'status',style:{minHeight:240,display:'flex',alignItems:'center',justifyContent:'center',color:error?C.bad:C.text3}},error||text('Loading domain trend…','正在加载域名趋势…'))
    }
    function TrafficAnalytics(props) {
      const { view, report } = props
      const [expandedHost,setExpandedHost] = React.useState(null)
      const stats = view.stats, totals = { up: report?.totals?.uploadBytes ?? 0, down: report?.totals?.downloadBytes ?? 0, req: report?.totals?.transactions ?? 0 }
      const hostRows = report?.hosts ?? []
      const selectedHost = hostRows.some(row=>row.host===expandedHost) ? expandedHost : null
      const selected = report?.totals
      const routes = report?.routes ? Object.fromEntries(report.routes.map(r=>[r.route,{up:r.uploadBytes,down:r.downloadBytes,req:r.transactions}])) : stats.byRoute
      return h('section', { 'aria-label': text('Traffic analytics', '流量统计'), style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center' } }, props.rangeControl, props.resolutionControl, props.timeControls),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' } },
          h('div', null, h('h2', { style: { fontSize: 17, margin: 0 } }, text('Traffic analytics', '流量统计')), h('p', { style: { color: C.text3, fontSize: 11, margin: '5px 0 0' } }, text('Persistent byte accounting · since ', '持久化字节统计 · 开始于 ') + timestamp(stats.startedAt))),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, h(Pill, { accent: view.proxy.enabled }, view.proxy.enabled ? text('Proxy enabled', '代理已启用') : text('Proxy disabled', '代理已禁用')), h(Pill, { accent: view.health.ok, bad: !view.health.ok }, view.health.ok ? text('Upstream reachable', '上游可达') : text('Upstream not verified', '上游未确认可达')))),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
          h(Stat, { label: text('Range total', '范围总流量'), value: bytes(totals.up + totals.down), hint: text('Selected range · persisted', '所选范围 · 已持久化') }),
          h(Stat, { label: text('Download', '下行'), value: bytes(totals.down), color: C.down, hint: text('Measured destination → DSH', '实测目标 → DSH') }),
          h(Stat, { label: text('Upload', '上行'), value: bytes(totals.up), color: C.up, hint: totals.req + ' ' + text('proxy transactions / tunnels', '个代理事务 / 隧道') }),
          h(Stat, { label: text('Transactions / tunnels', '事务 / 隧道'), value: String(totals.req) }),
          h(Stat, { label: text('Live download', '实时下行'), value: bytes(stats.rate.down) + '/s', color: C.down, hint: text('Recent completed 5-second mean', '最近完整秒桶均值（最多5秒）') }),
          h(Stat, { label: text('Live upload', '实时上行'), value: bytes(stats.rate.up) + '/s', color: C.up, hint: text('Recent completed 5-second mean', '最近完整秒桶均值（最多5秒）') }),
          h(Stat, { label: text('Domains', '域名数'), value: String(report?.totals?.domains ?? report?.hostCount ?? 0), hint: text('Cumulative ', '累计 ') + stats.connections.total + ' ' + text('connections', '条连接') })),
        h('details', { style: section }, h('summary', null, text('Recent 180 seconds throughput', '最近 180 秒吞吐')),
          h(Sparkline, { buckets: stats.buckets, bucketSeconds: 1, compact: true, label: text('Recent upload and download throughput', '最近上传下载吞吐曲线') })),
        h('details', { style: section, open: true }, h('summary', null, text('Traffic trend', '流量趋势')),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'space-between' } }, h('h3', { style: cardTitle }, text('Traffic history', '历史流量趋势')), h('span', null, text('Minute precision', '分钟精度'))),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12, fontSize: 12, color: C.text2 } },
            h('span', null, text('Range total ', '范围总量 ') + bytes(selected?.totalBytes)), h('span', { style: { color: C.down } }, '↓ ' + bytes(selected?.downloadBytes)), h('span', { style: { color: C.up } }, '↑ ' + bytes(selected?.uploadBytes)), h('span', null, (selected?.transactions ?? 0) + ' ' + text('transactions / tunnels', '个事务 / 隧道'))),
          h(Sparkline, { buckets: report?.trends ?? [], bucketSeconds: { second: 1, minute: 60, hour: 3600, day: 86400 }[props.resolution], label: text('Historical upload and download bytes', '历史上传下载字节曲线') }),
          h('p', { style: { fontSize: 11, color: C.text3, marginBottom: 0 } }, text('Permanent minute history is retained without automatic expiration.', '永久分钟历史不自动过期。'))),
        h('div', { style: section },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 12 } },
            h('h3', { style: { ...cardTitle, marginBottom: 0 } }, text('Per-domain traffic statistics', '分域名流量统计') + ' · ' + (report?.hostCount ?? 0)), h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, props.searchControl, props.sortControl)),
          h('div', {'aria-label':text('Shared domain traffic trend','共用域名流量趋势'),style:{width:'100%',minWidth:0,marginBottom:12}},
            h('div',{style:cardTitle},text('Domain traffic trend','域名流量趋势')+(selectedHost?' · '+selectedHost:'')),
            selectedHost ? h(HostTrend,{key:selectedHost,host:selectedHost,query:props.query}) : h('div',{style:{minHeight:240,display:'flex',alignItems:'center',justifyContent:'center',color:C.text3,fontSize:12}},text('Expand a domain to show its trend here.','展开任意域名，在此显示它的流量趋势。'))),
          h(HostTable, { expandedHost:selectedHost,onExpand:(host,open)=>setExpandedHost(previous=>open?host:previous===host?null:previous),hosts: hostRows, search: props.search, sortBy: props.sortBy, onSort: props.onSort, total: selected?.totalBytes ?? 0, query: props.query }),
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 12 } },
            h('span', { style: { fontSize: 11, color: C.text3 } }, hostRows.length ? `${props.offset + 1}–${props.offset + hostRows.length} / ${report.hostCount}` : '0 / 0'), h('div', null, props.previous, props.next)),
          h('p', { style: { fontSize: 11, color: C.text3, lineHeight: 1.6, marginBottom: 0 } }, text('All values use the selected range. Search and pagination do not change the share denominator. Expand a host for its route breakdown.', '所有数值使用所选范围。搜索分页不改变占比分母。展开域名查看路由明细。'))),
        h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
          h('div', { style: { ...section, flex: '1 1 260px' } }, h('h3', { style: cardTitle }, text('Upload / download distribution', '上传 / 下载分布')), h(SplitBar, { rows: [{ label: text('Download', '下行'), value: totals.down, color: C.down }, { label: text('Upload', '上行'), value: totals.up, color: C.up }] })),
          h('div', { style: { ...section, flex: '1 1 300px' } }, h('h3', { style: cardTitle }, text('Measured route distribution', '已计量路由分布')), h(SplitBar, { rows: Object.entries(routes).map(([route, row]: [string, any]) => ({ label: routeLabel(route), value: row.up + row.down, color: route === 'upstream' ? C.brand : route === 'blocked' ? C.bad : C.down })) }), h('p', { style: { fontSize: 11, color: C.text3, marginBottom: 0 } }, text('Includes retained historical routes. Excluded traffic does not enter this distribution.', '包含升级前保留的历史路由。排除流量不进入此分布。')))),
        h('div', { style: section }, h('h3', { style: cardTitle }, text('Route and connection details', '路由与连接明细')),
          h('div', { style: { overflowX: 'auto' } }, h('table', { style: { width: '100%', borderCollapse: 'collapse', textAlign: 'right', fontSize: 12 } },
            h('thead', null, h('tr', null, [text('Route', '路由'), text('Download', '下行'), text('Upload', '上行'), text('Total', '总流量'), text('Transactions / tunnels', '事务 / 隧道')].map(label => h('th', { key: label, style: { color: C.text3, padding: 8, fontWeight: 500 } }, label)))),
            h('tbody', null, Object.entries(routes).map(([route, row]: [string, any]) => h('tr', { key: route }, [routeLabel(route), bytes(row.down), bytes(row.up), bytes(row.up + row.down), row.req].map((value, i) => h('td', { key: i, style: { borderTop: '1px solid ' + C.border, padding: 8, fontVariantNumeric: 'tabular-nums', color: i === 1 ? C.down : i === 2 ? C.up : C.text2 } }, value))))))),
          h('p', { style: { fontSize: 12, color: C.text2 } }, text('Active connections: ', '活动连接：') + stats.connections.live + ' · ' + text('Cumulative connections: ', '累计连接：') + stats.connections.total + ' · ' + text('Proxy transactions / tunnels: ', '代理事务 / 隧道：') + totals.req)),
        h('div', { style: { ...section, fontSize: 11, color: C.text3, lineHeight: 1.7 } },
          h('p', { style: { marginTop: 0 } }, text('Only included traffic passing through the local proxy is measured. Excluded traffic and clients outside coverage are unmeasured. HTTP counts body bytes; CONNECT counts stream bytes and one tunnel transaction, without decrypting individual HTTP requests.', '仅统计经过本地代理的未排除流量。排除流量与覆盖外的客户端不计量。HTTP 统计正文；CONNECT 统计字节流并按一个隧道事务计数，不解密单独的 HTTP 请求。')),
          h('details', null, h('summary', { style: { cursor: 'pointer' } }, text('Storage coverage and limitations', '存储覆盖范围与限制')), h('p', null, report?.coverage.limitations)),
          props.reset))
    }
    function TrafficPanel() {
      const [view, setView] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [range, setRange] = React.useState('all')
      const [resolution, setResolution] = React.useState('auto')
      const [sortBy, setSort] = React.useState('totalBytes')
      const [search, setSearch] = React.useState('')
      const [offset, setOffset] = React.useState(0)
      const [report, setReport] = React.useState(null)
      const [from,setFrom] = React.useState('')
      const [to,setTo] = React.useState('')
      const [duration,setDuration] = React.useState('1')
      const [unit,setUnit] = React.useState('3600000')
      const [mark,setMark] = React.useState('')
      const [trendHost,setTrendHost] = React.useState('')
      const [meterName,setMeterName] = React.useState('')
      const queryArgs = () => {
        const args:any = {sortBy,search,offset:String(offset),limit:'20',timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}
        if(resolution!=='auto')args.resolution=resolution
        if(trendHost)args.host=trendHost
        if(range==='custom'||range==='since'){args.fromMs=String(new Date(from).getTime());if(range==='custom')args.toMs=String(new Date(to).getTime())}
        else if(range==='duration')args.durationMs=String(Number(duration)*Number(unit))
        else if(range==='meter'){args.markId=mark;if(to)args.toMs=String(new Date(to).getTime())}
        else args.range=range
        return args
      }
      const query = new URLSearchParams(queryArgs()).toString()
      const api = async (action, body?, method = 'POST') => {
        const response = await fetch('/traffic-accounting/api/' + action, body === undefined ? {} : {
          method, headers: { 'content-type': 'application/json', 'x-traffic-accounting-token': view?.token ?? '' }, body: JSON.stringify(body),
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
            const result = await api('report?' + query)
            if (alive) setReport(result)
          } catch (e) { if (alive) setError(e.message) }
        }
        void poll(); const timer = setInterval(poll, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [query])
      const run = async (action, body, method = 'POST') => {
        setBusy(true); setError('')
        try { const result = await api(action, body, method); setView(result); if (action === 'config') setDraft({ proxy: { enabled: result.proxy.enabled, upstream: result.proxy.upstream }, exclude: result.exclude.join('\n') }) }
        catch (e) { setError(e.message) } finally { setBusy(false) }
      }
      if (!view || !draft) return h('div', { style: section }, error || text('Loading traffic statistics…', '正在加载流量统计…'))
      const button = (label, onClick, disabled = busy) => h('button', { type: 'button', onClick, disabled, style: { ...inputStyle, margin: 4, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1 } }, label)
      const select = (value, onChange, options) => h('select', { value, onChange: event => onChange(event.target.value), 'aria-label': options[0][0] === 'all' ? text('Time range', '时间范围') : options[0][0] === 'auto' ? text('Bucket resolution', '时间粒度') : text('Sort domains by', '域名排序'), style: { ...inputStyle, margin: 4 } }, options.map(([key, label]) => h('option', { key, value: key }, label)))
      return h('div', { style: { height: '100%', overflowY: 'auto', boxSizing: 'border-box', padding: '10px 12px', color: C.text, background: C.bg, fontFamily: 'var(--dsw-font-family, system-ui)', display: 'flex', flexDirection: 'column', gap: 8 } },
        error && h('p', { role: 'alert', style: { color: '#e65b5b' } }, error),
        h('section', { style: section },
          h('h2', {style:{fontSize:15,margin:'0 0 8px'}}, text('Proxy settings', '代理设置')),
          h('label', null, h('input', { type: 'checkbox', role: 'switch', checked: draft.proxy.enabled, onChange: event => setDraft({ ...draft, proxy: { ...draft.proxy, enabled: event.target.checked } }) }), text(' Enable proxy', ' 启用代理')),
          h('label', { style: { display: 'block', marginTop: 8 } }, text('Upstream proxy address', '上游代理地址'), h('input', { type: 'text', value: draft.proxy.upstream, placeholder: 'socks5h://127.0.0.1:1080', onChange: event => setDraft({ ...draft, proxy: { ...draft.proxy, upstream: event.target.value } }), style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: 4 } })),
          h('details', null, h('summary', null, text('Exclusion rules', '排除规则')), h('textarea', { 'aria-label': text('Exclusion rules, one per line', '排除规则，每行一条'), value: draft.exclude, rows: 6, onChange: event => setDraft({ ...draft, exclude: event.target.value }), style: { ...inputStyle, width: '100%', boxSizing: 'border-box' } }), h('p', null, text('Excluded destinations connect directly without accounting. CIDRs match IP literals only; no extra DNS lookup.', '排除目标直连且不计数。CIDR 仅匹配 IP 字面量，不额外查询 DNS。'))),
          button(text('Apply / Save', '应用 / 保存'), () => void run('config', { proxy: draft.proxy, exclude: draft.exclude.split('\n').map(value => value.trim()).filter(Boolean) })),
          button(text('Test saved connection', '测试已保存连接'), () => void run('probe', {})),
          h('p', { role: 'status' }, (view.proxy.enabled ? text('Enabled', '已启用') : text('Disabled', '已禁用')) + ' · ' + (view.health.ok ? text('Upstream reachable', '上游可达') : view.health.error) + ' · ' + text('TCP health check; authentication is verified by transfers.', 'TCP 健康检查；认证由实际传输验证。')),
        ),
        h(TrafficAnalytics, {
          view, report, resolution:report?.resolution??'day', sortBy, search, offset, query: new URLSearchParams({fromMs:String(report?.start ?? 0),toMs:String(report?.end ?? Date.now()),resolution:report?.resolution??'day'}).toString(),
          rangeControl: select(range, value => { setRange(value); setResolution('auto'); setOffset(0) }, ['all','today','yesterday','1h','6h','24h','7d','30d','custom','since','duration','meter'].map(k=>[k,k])),
          resolutionControl: select(resolution,setResolution,[['auto','Auto'],['minute','Minute'],['hour','Hour'],['day','Day']]),
          timeControls: h('span', null,
            h('span',{role:'status',style:{fontSize:11,color:view.persistence?.error?C.bad:C.text3}},view.persistence?.error||('Last flush '+timestamp(view.persistence?.lastFlush))),
            button('Refresh',()=>void Promise.all([api('state'),api('report?'+query)]).then(([state,result])=>{setView(state);setReport(result)}).catch(e=>setError(e.message))),
            h('input',{value:trendHost,placeholder:'Exact host filter','aria-label':'Exact host filter',onChange:e=>{setTrendHost(e.target.value);setOffset(0)},style:inputStyle}),
            ['custom','since'].includes(range) && h('input',{type:'datetime-local','aria-label':'Start time',value:from,onChange:e=>setFrom(e.target.value),style:inputStyle}),
            ['custom','meter'].includes(range) && h('input',{type:'datetime-local','aria-label':'End time',value:to,onChange:e=>setTo(e.target.value),style:inputStyle}),
            range==='duration' && h('span',null,h('input',{type:'number',min:1,value:duration,'aria-label':'Recent duration',onChange:e=>setDuration(e.target.value),style:{...inputStyle,width:60}}),select(unit,setUnit,[['60000','Minutes'],['3600000','Hours'],['86400000','Days']])),
            range==='meter' && select(mark,setMark,[['','Select meter'],...(view.meters??[]).map(m=>[String(m.id),m.name])]),
            button('Export hosts',()=>void run('export',{...Object.fromEntries(Object.entries(queryArgs()).filter(([k])=>['range','fromMs','toMs','durationMs','markId','timeZone','host','search'].includes(k)).map(([k,v])=>[k,['range','timeZone','host','search'].includes(k)?v:Number(v)])),kind:'hosts'})),
            button('Export minutes',()=>void run('export',{range:range==='all'?'all':undefined,...Object.fromEntries(Object.entries(queryArgs()).filter(([k])=>['range','fromMs','toMs','durationMs','markId','timeZone','host','search'].includes(k)).map(([k,v])=>[k,['range','timeZone','host','search'].includes(k)?v:Number(v)])),kind:'minutes'}))),
          searchControl: h('input', { placeholder: text('Search domains / IPs', '搜索域名 / IP'), 'aria-label': text('Search domains / IPs', '搜索域名 / IP'), value: search, onChange: event => { setSearch(event.target.value); setOffset(0) }, style: inputStyle }),
          sortControl: select(sortBy, value => { setSort(value); setOffset(0) }, [['totalBytes', text('Total', '总流量')], ['downloadBytes', text('Download', '下行')], ['uploadBytes', text('Upload', '上行')]]),
          onSort: value => { setSort(value); setOffset(0) },
          previous: button(text('Previous', '上一页'), () => setOffset(Math.max(0, offset - 20)), offset === 0),
          next: button(text('Next', '下一页'), () => setOffset(offset + 20), offset + 20 >= (report?.hostCount ?? 0)),
          reset: button(text('Reset statistics', '重置统计'), () => { if (window.confirm(text('Clear permanent traffic and saved meters? Exports and temporary capture will remain.', '清除永久流量和计量标记？导出文件和临时捕获将保留。'))) void run('reset', {}) }),
        }),
        h('details', {style:section}, h('summary',null,'Saved meters'),
          h('input',{value:meterName,placeholder:'Meter name',onChange:e=>setMeterName(e.target.value),style:inputStyle}),
          h('input',{type:'datetime-local',value:from,'aria-label':'Meter start',onChange:e=>setFrom(e.target.value),style:inputStyle}),
          button('Create now',()=>void run('meters',{name:meterName})),button('Create at selected time',()=>void run('meters',{name:meterName,startTimeMs:new Date(from).getTime()})),
          (view.meters??[]).map(m=>h('div',{key:m.id},m.name+' · '+timestamp(m.startTimeMs)+' · '+Math.floor((Date.now()-m.startTimeMs)/60000)+' min',button('Use',()=>{setMark(String(m.id));setRange('meter')}),button('Rename',()=>{const name=window.prompt('Meter name',m.name);if(name)void run('meters',{id:m.id,name})}),button('Delete',()=>void run('meters/'+m.id,{},'DELETE'))))),
        h('details',{style:section,open:true},h('summary',null,'Temporary second-level capture'),
          view.capture?.active?.persistence?.error && h('p',{role:'alert',style:{color:C.bad}},view.capture.active.persistence.error),
          h('p',null,'Independent of permanent minute accounting. '+(view.capture?.active ? 'Capturing since '+timestamp(view.capture.active.start)+' · '+Math.floor((Date.now()-view.capture.active.start)/1000)+' s · '+bytes(Number(view.capture.active.totals?.uploadBytes??0)+Number(view.capture.active.totals?.downloadBytes??0)) : 'Disabled')),
          button('Start',()=>void run('capture/start',{}),busy||!!view.capture?.active),button('Stop and export',()=>void run('capture/stop',{}),busy||!view.capture?.active),
          (view.capture?.sessions??[]).filter(s=>s.id!==view.capture?.active?.id).map(s=>h('div',{key:s.id},s.state+' · '+timestamp(s.start)+' '+(s.error??''),button('Recover / export',()=>void run('capture/recover',{id:s.id})),button('Discard',()=>{if(window.confirm('Discard this temporary capture?'))void run('capture/discard',{id:s.id})})))),
        h('details',{style:section,open:true},h('summary',null,'Exports and storage'),
          h('p',null,bytes(view.persistence?.size)+' · Last flush '+timestamp(view.persistence?.lastFlush)+' · '+(view.persistence?.error||'Persistence healthy')+' · pending '+(view.persistence?.pending??0)),
          (view.capture?.exports??[]).map(e=>h('div',{key:e.id},h('a',{href:'/traffic-accounting/api/exports/'+e.id+'/download'},e.filename),' · '+bytes(e.size)+' · '+e.status+' · '+timestamp(e.start)+' — '+timestamp(e.end)+' · '+bytes(e.totalBytes),button('Delete export',()=>{if(window.confirm('Delete this CSV?'))void run('exports/'+e.id,{},'DELETE')})))),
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
