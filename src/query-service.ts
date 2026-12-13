import { Worker } from 'node:worker_threads'

/** SQL aggregation runs off the proxy event loop, using a read-only WAL connection. */
export class QueryService {
  worker: Worker
  pending = new Map<
    number,
    { resolve: (result: any) => void; reject: (error: Error) => void }
  >()
  nextId = 0
  closed = false
  failure?: Error
  constructor(file: string) {
    this.worker = new Worker(new URL('./query-worker.js', import.meta.url), {
      workerData: { file },
    })
    this.worker.on('message', ({ id, result, error }) => {
      const request = this.pending.get(id)
      if (!request) return
      this.pending.delete(id)
      if (error) request.reject(new Error(error))
      else request.resolve(result)
      if (!this.pending.size) this.worker.unref()
    })
    const failed = (error: Error) => {
      this.failure = error
      for (const request of this.pending.values()) request.reject(error)
      this.pending.clear()
    }
    this.worker.on('error', failed)
    this.worker.on('exit', (code) => {
      if (!this.closed)
        failed(new Error('Traffic query worker exited with code ' + code))
    })
    this.worker.unref()
  }
  call(action: 'report' | 'summary', args: any = {}) {
    if (this.closed || this.failure)
      return Promise.reject(
        this.failure ?? new Error('Traffic query service is closed')
      )
    if (this.pending.size >= 1000)
      return Promise.reject(new Error('Too many pending traffic queries'))
    return new Promise<any>((resolve, reject) => {
      const id = ++this.nextId
      this.pending.set(id, { resolve, reject })
      this.worker.ref()
      try {
        this.worker.postMessage({ id, action, args })
      } catch (error) {
        this.pending.delete(id)
        if (!this.pending.size) this.worker.unref()
        reject(error)
      }
    })
  }
  async close() {
    if (this.closed) return
    this.closed = true
    for (const request of this.pending.values())
      request.reject(new Error('Traffic query service is closing'))
    this.pending.clear()
    if (this.failure) {
      await this.worker.terminate()
      return
    }
    this.worker.ref()
    await new Promise<void>((resolve) => {
      this.worker.once('exit', () => resolve())
      this.worker.postMessage({ action: 'close' })
    })
  }
}
