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
dailyRetentionDays: 0 # unlimited; positive integer sets retained UTC days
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

The Traffic section restores the full accounting dashboard: cumulative total/download/upload cards, live rate cards, active/cumulative connections, a recent 180-second throughput chart, persisted history charts, upload/download distribution and measured route breakdowns. Per-domain statistics default to **All time**, so existing cumulative domains remain visible after an upgrade even when legacy history is unavailable. The domain/IP table shows upload, download, total, share of selected-range accounted traffic, transactions/tunnels, the last measured route where available, and first/last seen times. Expand a domain for its transfer breakdown. Search, column sorting and bounded pagination work with session/today/7-day/30-day/all-time ranges; switching ranges selects an appropriate chart resolution. Domain matching remains exact requested hostname/IP, without combining apex domains and subdomains or doing reverse DNS. Reset requires explicit browser confirmation.

HTTP measurements count forwarded body bytes. CONNECT/Upgrade measurements count tunnel stream bytes, including encrypted protocol overhead, rather than every HTTP header or packet on the wire. Upload is destination-bound; download is DSH-bound. Interrupted/failed transfers retain observed bytes; failed connection attempts may count transactions/connections with zero bytes. A CONNECT tunnel is **one proxy transaction**, regardless of how many encrypted HTTP requests it carries. No TLS interception or knowledge of encrypted request boundaries is claimed.

Only traffic observed through the included accounting path contributes to totals. Excluded traffic and traffic outside proxy coverage are **unmeasured**, with no invented estimates or excluded-byte totals. Hostnames come from requested destinations, not reverse DNS.

History is aggregated directly from recorder events, without saving individual chunks:

| Resolution | Retention |
| --- | --- |
| One second | 3 minutes |
| One minute | 7 days |
| One hour | 90 days |
| UTC day | Unlimited by default; `dailyRetentionDays` can bound it |
| Host/day aggregates | 90 days and at most 12,000 entries |

Cumulative totals remain independent of bucket expiry. The existing cumulative host table is bounded to 400 hosts; evicted host detail does not reduce cumulative totals. First-seen timestamps are available for newly recorded hosts; legacy records may have only last-seen timestamps. Rates use recent completed second buckets. Charts show existing buckets and their actual time coordinates; no legacy history is reconstructed from cumulative totals. Calendar ranges include today and the preceding 6 or 29 UTC days. Session totals are measured since process startup. Partial boundary trend buckets are omitted. Queries return coverage metadata describing historical start time, bounds and unavailable detail. A range total can exceed retained host detail.

## API and read-only agent tools

All endpoints use `/traffic-accounting/api`:

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/state` | Masked settings, health, coverage, cumulative statistics and mutation token |
| POST | `/config` | `{ "proxy": { "enabled": true, "upstream": "..." }, "exclude": ["..."], "dailyRetentionDays": 0 }` |
| POST | `/probe` | TCP test of saved upstream, excluded from traffic accounting |
| GET | `/report` | Range totals, trends, host aggregation and coverage |
| GET | `/hosts` | Search/filter/sort/paginate destination measurements |
| GET | `/history` | Measured time buckets |
| POST | `/reset` | Reset cumulative counters and all retained history, persist immediately |

Report query parameters: `range=session|today|7d|30d|all`, `groupBy=host|history`, `sortBy=totalBytes|uploadBytes|downloadBytes`, `limit=1..400`, `offset`, exact `host`, substring `search`, and `resolution=second|minute|hour|day`. JSON POSTs require `content-type: application/json` and the current `x-traffic-accounting-token`. Same-origin, trusted Host and browser fetch-site checks remain enforced with no permissive CORS. Tokens rotate on restart. `TRAFFIC_ACCOUNTING_TRUSTED_HOSTS` accepts additional comma-separated hosts; the historical `CLASH_VERGE_TRUSTED_HOSTS` remains a migration fallback, with the new variable taking precedence even when empty. The old API prefix and mode/node/subscription endpoints are removed.

Read-only agent tools are **disabled by default**. Set `enableTools: true` in the DSH plugin configuration and reload/restart the plugin to register them. This startup option is separate from the proxy settings API; it does not enable the proxy. When disabled, the plugin does not request the tools service or register any agent tools.

Enabled tools use the existing `ctx.inject(['tools'])` registration convention, so absent tools do not prevent the web panel from mounting:

- `traffic_status`: enabled state, masked upstream, health, rates, cumulative totals, start time and coverage.
- `traffic_report`: structured range totals, trends, hosts and limitations.
- `traffic_hosts`: structured sorted host results, with optional exact-host filtering.
- `traffic_history`: measured time buckets with selectable resolution.

For example:

```json
{ "range": "7d", "sortBy": "totalBytes", "limit": 20, "host": null }
```

All four tools are read-only. They cannot enable/disable the proxy, change upstreams/exclusions or reset statistics. The old `egress_mode` tool, four-mode model, subscriptions, parsers, node selection and latency ranking are removed.

## Storage, migration and security

Configuration is stored in `~/.dsh/storages/traffic-accounting/state.json`; statistics, including compact history, are in `stats.json`. Existing version-1 statistics are restored without resetting or adding overlapping cumulative totals. History begins at upgrade time; legacy totals do not have fabricated historical buckets. Legacy `~/.dsh/storages/clash-verge/` snapshots migrate independently when valid new counterparts are absent/invalid; sources are retained. Legacy `external`/`global` configuration migrates to enabled with its explicit upstream, while `off`/`direct` migrates to disabled. Missing explicit upstream disables the migrated proxy until the user configures one. Old nodes/subscription selections are not migrated.

Snapshots are replaced atomically with restricted temporary files, file fsync and POSIX directory fsync. Statistics flush every five seconds when changed, on normal exit/unload, and immediately on reset. Failed writes retain pending changes for retry. A crash can lose unflushed changes. POSIX files/directories use modes 0600/0700; Windows durability and permission guarantees depend on its filesystem.

One atomic `writer.lock/` directory prevents concurrent writers, including configuration writes. After a crash, verify all writers have stopped before manually removing that directory; automatic stale-lock reclamation is deliberately avoided. Stop the legacy plugin before upgrading, since it does not honor the lock. Never sum overlapping snapshot copies.

The local proxy listens only on `127.0.0.1` at an ephemeral port. It is a DSH process setting, not an operating-system proxy change or general proxy client. Local processes can reach it, so it is not an isolation boundary against other local users. No runtime dependency on `dsh-llm-mask` is introduced. The upstream MIT attribution and [LICENSE](LICENSE) are retained.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

`pnpm dev` watches the existing TypeScript host/browser builds. Tests retain transport, authentication, interrupted-transfer, CONNECT, storage, migration, writer-lock and browser contract coverage and add boolean settings, exclusion routing/zero recorder invocation, Node Fetch/curl, active-transfer changes, compact history and read-only tool coverage. Generated `lib/` is rebuilt and gitignored.
