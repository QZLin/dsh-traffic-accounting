import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { Ledger } from './ledger.js'
import { queryLedger } from './queries.js'

// The writer initializes and validates the schema before starting this read-only connection.
const reader = Object.create(Ledger.prototype) as Ledger
reader.db = new DatabaseSync(workerData.file, { readOnly: true })
reader.db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000')
parentPort!.on('message', ({ id, action, args }) => {
  if (action === 'close') {
    reader.db.close()
    parentPort!.close()
    return
  }
  try {
    reader.db.exec('BEGIN')
    const result =
      action === 'summary' ? reader.summary() : queryLedger(reader, args)
    reader.db.exec('COMMIT')
    parentPort!.postMessage({ id, result })
  } catch (error) {
    try {
      reader.db.exec('ROLLBACK')
    } catch {}
    parentPort!.postMessage({ id, error: error.message })
  }
})
