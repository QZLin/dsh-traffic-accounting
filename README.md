# dsh-traffic-accounting

**DSH proxy settings and persistent byte-level traffic accounting.**

This MIT-licensed fork of [dawnsss/dsh-clashVerge](https://github.com/dawnsss/dsh-clashVerge) retains its upstream transport infrastructure and attribution. It provides three capabilities: enabling a DSH-scoped proxy, configuring an upstream, and analyzing persistent traffic measurements. It does not change operating-system proxy settings or intercept TLS.

Install into a DSH web profile:

```bash
dsh plugin --profile web add github:QZLin/dsh-traffic-accounting
```

Open **Traffic / 流量统计** in the web sidebar. Node 22.15+ is required. The browser module keeps DSH's `__ModuleLoader__` and slots integration, borrowing React from the host. English and Chinese labels follow the browser language.

## Proxy settings

```yaml
proxy:
  enabled: true
  upstream: socks5h://127.0.0.1:1080
exclude:
  - localhost
  - 127.0.0.0/8
  - ::1/128
  - "*.local"
  - "*.lan"
  - "*.internal"
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
  - 169.254.0.0/16
  - 100.64.0.0/10
  - fc00::/7
  - fe80::/10
enableTools: false # opt in to read-only agent tools; restart/reload after changing
```

The default is disabled. The Proxy section has an enable switch, upstream field, editable exclusion rules, Apply/Save, a test of the saved upstream, and health/error status. Supported upstreams are HTTP, HTTPS, SOCKS5, SOCKS5H and Trojan, including existing authentication and TLS options. Bare `host:port` means HTTP. Credentials are masked in every state/status response, and saving the unchanged masked value preserves the stored secret. Secrets remain in restricted local configuration storage.

When enabled, one Undici dispatcher sends supported Node Fetch traffic to the existing loopback accounting proxy. This replaces and remembers the original dispatcher; it does not layer another policy installation. The stock DSH environment-policy installer always bypasses loopback, so it cannot express removal of the editable loopback exclusions. This plugin instead uses a single Undici ProxyAgent and enforces all exclusions at the local proxy boundary.

Proxy environment variables are published only within DSH for newly spawned clients. Disabling immediately restores all original variables and the original dispatcher. Ordinary disabled traffic is neither intercepted nor counted. Included traffic always uses the configured upstream. Connection/authentication failures return errors; there is no direct fallback. The TCP health check is diagnostic, not proof that authentication or a destination works.

Settings changes affect new proxy requests/connections. Node Fetch pools are retired gracefully on changes, so subsequent calls can use the new settings while active transfers finish on their original route. Already established CONNECT/Upgrade connections retain their route and accounting decision for their lifetime, including encrypted requests reused inside them. Existing included transfers can finish accounting after disable; newly dispatched disabled requests are unmeasured. Existing child processes retain their inherited environment. Unload closes active local proxy connections and flushes statistics.

## Exclusion policy

Excluded destinations connect through native direct transport. This branch does not call the real recorder: it bypasses configured upstream selection, upload/download measurements, transactions, connections, host rankings and historical aggregates. Counters are never adjusted by subtracting excluded traffic afterward.

Rules support exact hostnames, `*.domain` subdomain suffixes, IPv4/IPv6 literals and IPv4/IPv6 CIDRs. Hostnames are case insensitive; exact `example.com` does not match `a.example.com`, and `*.example.com` does not match the apex. IPs are compared numerically, IPv6 spelling is canonicalized, CIDRs are normalized to network addresses, and duplicates are removed. Invalid rules are rejected before changing configuration. There are no regular expressions or executable expressions. An empty exclusion list is valid: no private or loopback ranges are forcibly excluded.

Hostname rules match the requested hostname. CIDRs match **IP-literal destinations only**. The policy performs no DNS queries just to test exclusions and does not reinterpret a hostname as its resolved address. Existing upstream SOCKS5/SOCKS5H/Trojan DNS behavior is preserved.

`NO_PROXY` and `no_proxy` are both explicitly cleared while enabled and restored on disable. This intentionally sends proxy-aware children through the local policy: curl, Node and other clients interpret exact hosts, suffixes and CIDRs differently. The local proxy is the independent safety boundary and implements consistent rules for clients reaching it. Node Fetch and curl paths are verified with local integration tests. `NODE_USE_ENV_PROXY=1` is published for supporting Node child versions (22.21+/24+); older Node children need their own proxy support. Children overriding variables, custom dispatchers, workers, raw sockets and clients ignoring proxy settings are outside coverage. DSH helpers explicitly choosing a different dispatcher or replay environment can also bypass coverage.

## Traffic analytics

Proxy settings appear in a group at the top of the statistics page. A compact range toolbar, small metrics and a collapsible trend leave the searchable domain/IP table as the main content. The table uses server-side SQL sorting and pagination, shows download/upload/total, traffic share, transactions, all routes used, and first/last activity within the range. Expanding a host adds only one compact status line to the row; its persisted trend appears in the shared full-width chart above the domain table. Only one domain is expanded at a time. Recent throughput and historical trends also use full-width charts. Exact destination identity is preserved: apex domains and subdomains remain separate, with no reverse DNS.

Permanent accounting is always enabled for included traffic observed through the proxy. SQLite is the only source of permanent totals, hosts, routes and history. Report and status aggregation runs in a read-only worker with a consistent WAL snapshot, keeping slow queries off the proxy event loop. Each host/route/minute combination has one aggregate row. There is no request or packet log and no automatic expiration or host limit.

Ranges include all time, today, yesterday, 1/6/24 hours, 7/30 days, custom start/end, since a timestamp, a recent duration, and since a saved meter. Start is inclusive; end is exclusive. Input boundaries are rounded down to UTC minute boundaries; an omitted end includes the current minute. Reports return effective `fromMs`/`toMs`. Browser inputs and displays use local time; browser calendar presets pass an IANA timezone, including daylight-saving transitions. API/tool calendar presets default to UTC. History supports minute/hour/day resolution and displays only persisted buckets; live throughput uses a separate recent second recorder.

Saved meters are named, minute-aligned query anchors. Create at now or a historical time, select, rename or delete them. None of these actions resets traffic. A direct duration input queries recent minutes, hours or days without saving a mark.

Temporary second-level capture is disabled by default. Start creates an independent session database and continues permanent recording normally. Stop flushes the session and streams per-second/host/route CSV plus a JSON session summary into `exports/`. This data is never merged into permanent history. The summary includes duration, upload/download/total, transactions and host count. Only a verified, synced export permits deletion of its session database and WAL/SHM files. Failed exports retain the database for retry. Interrupted sessions are detected at startup and require recovery/export or explicit discard; they never automatically resume. If the end time was interrupted, the summary uses the last observed bucket; missing session metadata uses file creation time for the start.

Exports are listed with time bounds, size and status, and support download and explicit deletion. Permanent host-summary and minute-detail exports use the selected effective range and filters and run in a worker thread against a consistent read snapshot. CSV uses RFC 4180 quoting and protects spreadsheet formula cells. Files never expire. Clear requires browser confirmation and removes permanent buckets, event summaries and meters in one transaction; it preserves settings, exclusions, exports and independent captures.

HTTP measurements count forwarded body bytes. CONNECT/Upgrade measurements count tunnel stream bytes, including encrypted protocol overhead, rather than every HTTP header or packet on the wire. Upload is destination-bound; download is DSH-bound. Interrupted/failed transfers retain observed bytes; failed connection attempts may count transactions/connections with zero bytes. A CONNECT tunnel is **one proxy transaction**, regardless of how many encrypted HTTP requests it carries. No TLS interception or knowledge of encrypted request boundaries is claimed.

Only traffic observed through the included accounting path contributes to totals. Excluded traffic and traffic outside proxy coverage are **unmeasured**, with no invented estimates or excluded-byte totals. Hostnames come from requested destinations, not reverse DNS.

## API and read-only agent tools

All endpoints use `/traffic-accounting/api`:

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/state` | Masked settings, health, coverage, cumulative statistics and mutation token |
| POST | `/config` | `{ "proxy": { "enabled": true, "upstream": "..." }, "exclude": ["..."] }` |
| POST | `/probe` | TCP test of saved upstream, excluded from traffic accounting |
| GET | `/report` | Range totals, trends, host aggregation and coverage |
| GET | `/hosts` | Search/filter/sort/paginate destination measurements |
| GET | `/history` | Measured time buckets |
| GET / POST | `/meters` | List or create/rename meter anchors |
| DELETE | `/meters/:id` | Delete an anchor without changing traffic |
| GET | `/capture/status` | Active and interrupted capture status |
| POST | `/capture/start`, `/capture/stop` | Explicit temporary capture controls |
| POST | `/capture/recover`, `/capture/discard` | Recover/export or discard an interrupted session by id |
| POST | `/export` | Export selected permanent range (`kind: hosts` or `minutes`) |
| GET | `/exports`, `/exports/:id/download` | List or download exports |
| DELETE | `/exports/:id` | Explicitly delete an export |
| POST | `/reset` | Clear permanent ledger and meters in one transaction |

Report query parameters: `range=all|today|yesterday|1h|6h|24h|7d|30d`, `fromMs`, `toMs`, `durationMs`, `markId`, `timeZone`, `sortBy=totalBytes|uploadBytes|downloadBytes`, `limit=1..1000`, `offset`, exact `host`, substring `search`, and `resolution=minute|hour|day`. Conflicting range selectors and invalid arguments are rejected. SQL uses prepared parameters and whitelisted grouping/sort fields. JSON mutations (POST and DELETE) require `content-type: application/json` and the current `x-traffic-accounting-token`. Same-origin, trusted Host and browser fetch-site checks remain enforced with no permissive CORS. Tokens rotate on restart. `TRAFFIC_ACCOUNTING_TRUSTED_HOSTS` accepts additional comma-separated hosts; the historical `CLASH_VERGE_TRUSTED_HOSTS` remains a migration fallback, with the new variable taking precedence even when empty. The old API prefix and mode/node/subscription endpoints are removed.

Read-only agent tools are **disabled by default**. Set `enableTools: true` in the DSH plugin configuration and reload/restart the plugin to register them. This startup option is separate from the proxy settings API; it does not enable the proxy. When disabled, the plugin does not request the tools service or register any agent tools.

Enabled tools use the existing `ctx.inject(['tools'])` registration convention, so absent tools do not prevent the web panel from mounting:

- `traffic_status`: enabled state, masked upstream, health, rates, cumulative totals, start time and coverage.
- `traffic_report`: structured range totals, trends, hosts and limitations.
- `traffic_hosts`: structured sorted host results, with optional exact-host filtering.
- `traffic_history`: measured permanent minute/hour/day buckets with optional exact-host filtering.
- `traffic_meters`: saved meter names and timestamps.

For example:

```json
{ "range": "7d", "sortBy": "totalBytes", "limit": 20, "host": null }
```

All five tools are read-only. They query SQLite and cannot change settings, meters, captures, exports or statistics. `traffic_status` includes database health and temporary capture status, explicitly separate from permanent totals. The old `egress_mode` tool, four-mode model, subscriptions, parsers, node selection and latency ranking are removed.

## Storage, migration and security

Storage is under `~/.dsh/storages/traffic-accounting/`:

```text
state.json        proxy settings and exclusions
traffic.sqlite    permanent minute ledger, events and meters
sessions/         independent temporary second capture databases
exports/          CSV files and summary metadata, retained until explicit deletion
```

The normalized permanent schema has `traffic_hosts`, `traffic_minute_buckets` (keyed by minute/host/route), `traffic_meta`, `traffic_event_minutes`, and `meter_marks`. Host/time and route/time indexes support reports. Session databases use `traffic_second_buckets`. Schema version uses `PRAGMA user_version`; unsupported versions fail clearly. Startup uses `quick_check`, foreign keys, WAL, `synchronous=FULL` and a one-second busy timeout. No native dependency is required: storage uses Node's built-in `node:sqlite` APIs available in Node 22.15.

Traffic deltas are flushed approximately every second, in transactions of at most 2,000 rows with event-loop yields between batches. Failed batches remain pending for retry; the panel exposes database/WAL size, pending rows, last successful flush and errors. Previously committed records survive crashes; a crash can lose the current uncommitted batch (normally up to one second, longer during storage failure). Normal unload closes proxy connections, flushes and checkpoints/ closes databases. If storage cannot accept the final batch, teardown reports an error; memory-only pending deltas cannot survive process termination. Restore disk space/permissions promptly.

No `stats.json` history is imported, reconstructed, written or deleted. A fresh SQLite ledger starts on upgrade. Ordinary legacy proxy configuration may still migrate into `state.json`; historical JSON files remain untouched. Configuration and export metadata use restricted atomic writes. POSIX files/directories use 0600/0700 permissions.

One atomic `writer.lock/` directory prevents multiple DSH accounting writers. After a crash, verify every writer has stopped before explicitly removing that directory; automatic stale-lock reclamation is avoided. Stop the legacy plugin before upgrading.

For a simple consistent backup, stop the plugin normally and copy `traffic.sqlite`, `state.json`, `sessions/` and `exports/`. For live backups use SQLite's backup facility; copying only the main database while WAL is active can omit committed rows. Monitor database plus WAL size and free disk space. There is no automatic vacuum or retention. Explicit clear removes logical records; SQLite may retain reusable pages, so file size need not immediately shrink. Export or back up before clearing. Exports and capture databases have independent deletion controls.

The local proxy listens only on `127.0.0.1` at an ephemeral port. It is a DSH process setting, not an operating-system proxy change or general proxy client. Local processes can reach it, so it is not an isolation boundary against other local users. No runtime dependency on `dsh-llm-mask` is introduced. The upstream MIT attribution and [LICENSE](LICENSE) are retained.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm bench
pnpm build
```

`pnpm dev` watches the existing TypeScript host/browser builds. Tests retain transport, authentication, interrupted-transfer, CONNECT, configuration migration, writer-lock and browser contract coverage and add SQLite persistence/retry, SQL queries, meters, capture recovery, streaming CSV and read-only tool coverage. Generated `lib/` is rebuilt and gitignored.
