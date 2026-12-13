import net from 'node:net'
import { domainToASCII } from 'node:url'

export const DEFAULT_EXCLUSIONS = ['localhost', '127.0.0.0/8', '::1/128', '*.local', '*.lan', '*.internal', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', 'fc00::/7', 'fe80::/10']

function ip(value: string): { value: bigint; bits: number } | undefined {
  const family = net.isIP(value)
  if (family === 4) return { value: value.split('.').reduce((n, part) => (n << 8n) | BigInt(part), 0n), bits: 32 }
  if (family !== 6) return undefined
  let expanded = value.toLowerCase()
  if (expanded.includes('.')) {
    const position = expanded.lastIndexOf(':')
    const v4 = ip(expanded.slice(position + 1))!
    expanded = expanded.slice(0, position + 1) + (v4.value >> 16n).toString(16) + ':' + (v4.value & 65535n).toString(16)
  }
  const halves = expanded.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const parts = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left
  return { value: parts.reduce((n, part) => (n << 16n) | BigInt('0x' + part), 0n), bits: 128 }
}
function formatIp(value: bigint, bits: number) {
  if (bits === 32) return [24n, 16n, 8n, 0n].map(shift => Number((value >> shift) & 255n)).join('.')
  // URL implements canonical IPv6 compression.
  const full = Array.from({ length: 8 }, (_, i) => ((value >> BigInt((7 - i) * 16)) & 65535n).toString(16)).join(':')
  return new URL('http://[' + full + ']').hostname.slice(1, -1)
}
function hostname(value: string) {
  const ascii = domainToASCII(value.toLowerCase().replace(/\.$/, ''))
  if (!ascii || ascii.length > 253 || !ascii.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error('invalid exclusion rule')
  // Reject malformed addresses rather than interpreting them as hostnames.
  if (/^[\d.]+$/.test(ascii)) throw new Error('invalid exclusion IP')
  return ascii
}
export function normalizeRules(rules: unknown): string[] {
  if (!Array.isArray(rules) || rules.length > 1024) throw new Error('exclude must be an array of at most 1024 rules')
  return [...new Set(rules.map(rule => {
    if (typeof rule !== 'string') throw new Error('exclusion rules must be strings')
    const raw = rule.trim().toLowerCase()
    const [address, prefix, extra] = raw.split('/')
    const parsed = ip(address)
    if (prefix !== undefined) {
      if (!parsed || extra !== undefined || !/^\d+$/.test(prefix) || Number(prefix) > parsed.bits) throw new Error('invalid exclusion CIDR')
      const shift = BigInt(parsed.bits - Number(prefix))
      return formatIp((parsed.value >> shift) << shift, parsed.bits) + '/' + Number(prefix)
    }
    if (parsed) return formatIp(parsed.value, parsed.bits)
    if (raw.startsWith('*.')) return '*.' + hostname(raw.slice(2))
    return hostname(raw)
  }))]
}
export function isExcluded(destination: string, rules: string[]) {
  const host = destination.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const target = ip(host)
  return rules.some(rule => {
    const [address, prefix] = rule.split('/')
    const network = ip(address)
    if (network) {
      if (!target || network.bits !== target.bits) return false
      const shift = BigInt(network.bits - (prefix === undefined ? network.bits : Number(prefix)))
      return (target.value >> shift) === (network.value >> shift)
    }
    if (target) return false
    if (rule.startsWith('*.')) return host.endsWith(rule.slice(1)) && host !== rule.slice(2)
    return host === rule
  })
}
