# dsh-traffic-accounting

**Persistent byte-level traffic accounting, per-host attribution and optional network egress routing for DeepSeek Harness.**

The local proxy records traffic as it flows and saves cumulative statistics across DSH restarts. Restarting the harness should not erase the bytes already observed. The **流量统计 / Traffic Accounting** panel puts cumulative traffic, current rates, recent throughput and destination ranking first; routing controls remain available below the reports.

This project is an MIT-licensed fork of [dawnsss/dsh-clashVerge](https://github.com/dawnsss/dsh-clashVerge). Its routing infrastructure is retained to make traffic observable and attributable.

## Installation

```bash
dsh plugin --profile web add github:QZLin/dsh-traffic-accounting
```

Open **流量统计** in the Web sidebar. The default `off` mode preserves the launch environment; select `direct` to account for supported traffic without an upstream proxy. Node 22.15 or later is required. The host profile must supply `@deepseek-ai/dsh-http-proxy`; if it cannot be resolved, the panel reports that only proxy-aware children can follow the environment policy.

## What is measured

Counters describe bytes observed at the local proxy's stream boundary, rather than physical network-interface usage:

- Absolute-form HTTP requests count request and response **body** bytes. HTTP headers and framing are not counted on this path.
- HTTP Upgrade traffic also counts the forwarded upgrade handshake and subsequent stream bytes.
- CONNECT tunnels count the bytes forwarded in each direction after establishment. For HTTPS this includes encrypted TLS stream bytes, including TLS overhead; the plugin does not decrypt them.
- Upload is toward the destination; download is toward the caller. Retried and interrupted transfers retain the bytes observed before interruption.
- IP/TCP packet headers, retransmissions at the network layer, and traffic bypassing this proxy are not measured. Upstream handshake overhead is not a separate interface accounting metric.

The stored `req` field remains schema-compatible, but means **proxy transactions/tunnels**: one absolute-form HTTP request or one CONNECT tunnel. Several encrypted HTTP requests can share one HTTPS tunnel and still count as one transaction. There is no TLS interception and no claim to identify HTTP request boundaries inside encrypted tunnels.

Host attribution uses the actual destination hostname supplied to CONNECT or the absolute URL, normalized to lowercase. Route and mode totals describe the route used and the mode at the time of the transaction. A host's `route` and `mode` columns show its most recently observed route/mode; they do not partition that host's lifetime totals. Global route/mode totals retain those distributions.

The plugin does not attribute traffic to individual DSH tasks or sessions.

## Coverage and compatibility

The plugin installs the existing `@deepseek-ai/dsh-http-proxy` policy through the **global Undici dispatcher**, and publishes proxy environment variables for newly spawned children. Native Fetch requests using that dispatcher and child tools that honor those variables can be observed. Custom dispatchers, direct socket clients, and tools that ignore proxy variables can bypass accounting. Coverage is conditional, rather than a guarantee that all DSH network traffic is captured. No individual shell tool is promised here without a verified proxy path.

[dsh-llm-mask](https://github.com/QZLin/dsh-llm-mask) rewrites virtual Gateway URLs before native Fetch dispatch. This plugin sees the rewritten Gateway hostname through the normal proxy path when that Fetch uses the installed dispatcher. Neither plugin needs a direct integration or runtime dependency on the other.

No system-wide proxy settings, TUN, global Fetch interception, private replacement dispatcher, or separate reporting transport are introduced.

## Statistics and dashboard

The overview displays cumulative upload/download and total traffic since the last reset, current five-second average rates, statistics start time, and live/cumulative connections. The dashboard also includes a recent throughput chart, the Top 20 destinations (upload, download, total, transactions, last route and activity), direct/upstream distribution, mode distribution and fallback/blocked counts.

The version 1 statistics snapshot retains:

- Cumulative upload/download, transactions and cumulative connections.
- Per-host counters, last activity, last route and mode, with at most 400 hosts retained. Least recently seen hosts are evicted; aggregate totals remain intact.
- Per-route and per-mode counters, fallback/blocked counts and last event details.
- At most 180 one-second chart buckets, limited to the recent window.

Cumulative totals and their original start time survive restart. Live connections always restore to zero; cumulative connection counts survive. Old chart buckets expire, so there is **no detailed long-term time-series history**. Statistics reset starts a new accounting window, clears cumulative/event statistics and immediately attempts persistence. Existing sockets may continue recording subsequent bytes into the new window.

## Storage, migration and durability

Configuration lives in `~/.dsh/storages/traffic-accounting/state.json`; statistics live separately in `stats.json`. On POSIX, the storage directory uses `0700` and both temporary and final files use `0600`. Configuration can contain credential-bearing upstream URLs. API/UI upstream descriptors mask credentials; do not publish storage files.

At startup, `state.json` and `stats.json` migrate **independently** from `~/.dsh/storages/clash-verge/`:

1. A valid new file always takes precedence, including when both locations contain valid snapshots.
2. A missing or invalid new file can recover from a valid legacy counterpart. JSON and state/statistics schema validation completes before acceptance.
3. Migration writes a restricted temporary file and atomically renames it. Legacy originals are never deleted or modified. Failure retains the source and logs a warning with recovery guidance.
4. Snapshots are never added together: they may overlap. Repeated startup restores one selected snapshot and never duplicates totals. A new state file can coexist with migrated legacy statistics, and vice versa.

Statistics flush every five seconds when durable counters or fallback/blocked event details change. Clean unload and normal process exit flush pending changes. Reset requests an immediate flush. Failed writes retain pending changes for a subsequent retry and clean up temporary files; failures before rename leave the previous snapshot intact. Invalid statistics are rejected before modifying live counters and reported with a warning.

Writes fsync the temporary file before rename and fsync the containing directory after rename on POSIX. A directory-sync failure after rename is reported and retried; the replacement has already occurred. Atomic rename alone does not guarantee survival of sudden power loss. Filesystem/platform support and hardware still limit durability, and a crash can lose changes since the last successful flush. Windows does not receive the POSIX permission/directory-fsync guarantees.

### Multiple DSH processes

The plugin enforces **one writer per storage directory**, without assuming the host runtime is a singleton. Startup atomically creates `writer.lock/` before migration, restoration or proxy policy installation. A second plugin instance/process fails with an actionable message, rather than overwriting another process's counters. The lock also covers configuration. Clean unload and normal exit release ownership after the final statistics flush.

After abrupt termination (for example SIGKILL), the lock deliberately remains. Stop/verify all writers first, then remove only `~/.dsh/storages/traffic-accounting/writer.lock/` and restart. `owner.json` records the PID and start time for diagnosis; a PID alone does not prove ownership because it can be reused. Automatic stale-lock reclamation and snapshot merging are avoided because they can admit concurrent writers or duplicate historical totals. Use a local filesystem with reliable atomic directory creation and rename semantics.

Old plugin versions do not honor this lock: stop/remove the legacy plugin before enabling this version. Concurrent legacy writes cannot be coordinated retroactively. Back up both snapshot locations before manual recovery; choose one valid snapshot, never sum overlapping copies.

## Optional network egress

| Mode | Behavior |
| --- | --- |
| `off` | Restore the launcher's policy; ordinary traffic bypasses this recorder. Existing connections already through the proxy may finish and still count. |
| `direct` | Supported traffic passes through the recording proxy and connects directly. |
| `external` | Public destinations use the upstream; private/intranet and loopback destinations stay direct. An unavailable upstream falls back to direct and records a fallback event. |
| `global` | All destinations except loopback and explicit bypasses use the upstream. Default `globalFailClosed: true` refuses traffic when it is unavailable and records blocked events. Disabling it permits direct fallback. |

The loopback proxy binds only to `127.0.0.1` on an ephemeral port. Mode switching affects subsequent requests and newly spawned children; existing tunnels keep their route. Upstream TCP health is checked every 15 seconds, with node probing and automatic selection retained. TCP reachability is a diagnostic, not proof that upstream authentication or destination access succeeds. Teardown stops accepting requests, closes active proxy connections (including CONNECT/Upgrade sockets), restores policy/environment and flushes statistics before releasing the writer lock.

Upstreams support bare `host:port` (HTTP), `http://`, `https://`, `socks5://`, `socks5h://` and `trojan://password@host:port`. Subscriptions support Clash YAML, base64 URI lists and plain URI lists, with unsupported nodes reported. Manual selection, fastest reachable node selection, subscription refresh, bypass entries, intranet suffixes and diagnostics remain available.

Optional **Clash Verge auto-detection** still reads its real `verge.yaml` / `clash-verge.yaml` configuration and mixed port, defaulting to 7897 when no configuration is found. This integration is separate from the project's identity and does not modify Clash Verge configuration.

## API and agent tool

The primary API is `/traffic-accounting/api`. `GET state` returns the report and per-process mutation token. Mutations are JSON POSTs with `x-traffic-accounting-token`:

| Endpoint | Purpose |
| --- | --- |
| `mode` | Switch `off`, `direct`, `external` or `global`. |
| `config` | Set upstream, bypasses, intranet suffixes and fail-closed policy. |
| `subscription` | Refresh or clear a subscription URL. |
| `node`, `nodes/probe` | Select a node or probe nodes. |
| `probe` | Refresh current upstream health. |
| `reset` | Reset and immediately persist the accounting window. |

The old `/clash-verge/api` prefix temporarily aliases the same authenticated handler, and `x-clash-verge-token` remains accepted. Tokens rotate on restart. Same-origin, trusted Host and content-type checks remain enforced; there is no permissive CORS. Use `TRAFFIC_ACCOUNTING_TRUSTED_HOSTS` for additional comma-separated trusted hosts. `CLASH_VERGE_TRUSTED_HOSTS` is a deprecated migration alias; the new variable takes precedence, even when empty.

The backward-compatible agent tool remains `egress_mode`, for example `{ "mode": "direct" }`. It controls routing and returns a traffic summary; it does not define or reset the accounting mechanism.

Identity: npm/browser module `dsh-traffic-accounting`; Cordis plugin, Host Entry and panel `traffic-accounting`; settings/API namespace `/traffic-accounting/`.

## Development

```bash
git clone https://github.com/QZLin/dsh-traffic-accounting.git
cd dsh-traffic-accounting
pnpm install
pnpm typecheck
pnpm test
pnpm bench
pnpm build
```

`pnpm dev` watches the existing TypeScript host and browser builds. Generated `lib/` is rebuilt from `src/` and remains gitignored. The test suite covers proxy/upstream/subscription behavior, persistent statistics, independent migration, permissions, writer exclusion, API/host and browser contracts. The benchmark exercises the recorder/proxy without adding a database or per-chunk disk writes.
