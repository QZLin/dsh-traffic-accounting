import { normalizeRules } from './exclusions.js'
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Restrict existing directories as well as newly created ones. */
export function secureDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
}

/** Sync contents before replacement and the directory after replacement on POSIX. */
export function atomicWrite(file: string, content: string) {
  const directory = path.dirname(file)
  secureDirectory(directory)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    const fd = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(fd, content); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporary, file)
    if (process.platform !== 'win32') {
      const dir = openSync(directory, 'r')
      try { fsyncSync(dir) } finally { closeSync(dir) }
    }
  } finally { rmSync(temporary, { force: true }) }
}

/** Never reclaim automatically: PID reuse and racing stale-lock removal are unsafe. */
export function acquireWriterLock(directory: string) {
  secureDirectory(directory)
  const lock = path.join(directory, 'writer.lock')
  try { mkdirSync(lock, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Traffic Accounting storage is locked at ${lock}. Stop the other writer; after a crash, verify no writer remains before removing this directory.`)
    throw error
  }
  try { writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { mode: 0o600 }) }
  catch (error) { rmSync(lock, { recursive: true }); throw error }
  let released = false
  const release = () => {
    if (released) return
    released = true
    rmSync(lock, { recursive: true, force: true })
  }
  return release
}

export function validateState(data: any) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid state object')
  if (data.proxy !== undefined && (!data.proxy || typeof data.proxy.enabled !== 'boolean' || typeof data.proxy.upstream !== 'string')) throw new Error('invalid proxy settings')
  if (data.dailyRetentionDays !== undefined && (!Number.isInteger(data.dailyRetentionDays) || data.dailyRetentionDays < 0)) throw new Error('invalid daily retention')
  if (data.exclude !== undefined) normalizeRules(data.exclude)
  if (data.mode !== undefined && !['off', 'direct', 'external', 'global'].includes(data.mode)) throw new Error('invalid state mode')
  for (const key of ['upstream', 'selected']) if (data[key] !== undefined && typeof data[key] !== 'string') throw new Error(`invalid state ${key}`)
  for (const key of ['bypass', 'intranetSuffixes']) if (data[key] !== undefined && (!Array.isArray(data[key]) || !data[key].every(item => typeof item === 'string'))) throw new Error(`invalid state ${key}`)
  if (data.nodes !== undefined && (!Array.isArray(data.nodes) || !data.nodes.every(node => node && typeof node.id === 'string' && typeof node.url === 'string'))) throw new Error('invalid state nodes')
  if (data.globalFailClosed !== undefined && typeof data.globalFailClosed !== 'boolean') throw new Error('invalid state policy')
  if (data.subscription !== undefined && (!data.subscription || typeof data.subscription !== 'object' || Array.isArray(data.subscription) || typeof data.subscription.url !== 'string')) throw new Error('invalid state subscription')
}

/** Independent snapshots: valid new data wins, invalid new data can recover from legacy. */
export function migrateStorage(directory: string, legacy: string, validateStatistics: (data: any) => void, log: (message: string) => void, warn: (message: string) => void) {
  secureDirectory(directory)
  for (const name of ['state.json', 'stats.json']) {
    const validate = name === 'state.json' ? validateState : validateStatistics
    const target = path.join(directory, name)
    let validNew = false
    try {
      validate(JSON.parse(readFileSync(target, 'utf8')))
      validNew = true
    } catch (error) {
      if (error.code !== 'ENOENT') warn(`New ${name} is unreadable or invalid; attempting legacy recovery. Check the storage files.`)
    }
    if (validNew) {
      try { if (process.platform !== 'win32') chmodSync(target, 0o600) }
      catch { throw new Error(`Cannot restrict permissions for ${name}; repair storage permissions before restarting.`) }
      continue
    }
    try {
      const content = readFileSync(path.join(legacy, name), 'utf8')
      validate(JSON.parse(content))
      atomicWrite(target, content)
      log(`Migrated legacy ${name} to Traffic Accounting storage; legacy source retained.`)
    } catch (error) {
      if (error.code !== 'ENOENT') warn(`Cannot migrate legacy ${name}; source retained. Check JSON schema, storage permissions and available disk space.`)
    }
  }
}
