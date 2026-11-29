import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { SessionCleanup, type CleanupRegistry, type SessionCleanupHost } from '../src/app/session-cleanup.ts'
import { KV } from '../src/kv.ts'
import { reference } from './fixtures/deployment.ts'

const NOW = Date.parse('2026-11-29T00:00:00Z')
const DAY = 86_400_000
const worker = (id: string) => `session-worker-${id}`

/** A minimal ended ticket; the cleanup reads only these fields. */
const endedTicket = (id: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id,
  ended: { at: new Date(NOW - 40 * DAY).toISOString(), by: 'human', outcome: 'completed' },
  undelivered: [],
  ...overrides,
} as unknown as Ticket)

function harness(tickets: Ticket[], archived: string[], options: { remove?: SessionCleanupHost['remove'] } = {}) {
  const values = new Map<string, unknown>()
  const remove = options.remove ?? vi.fn(async () => ({ ok: true }))
  const logger = { warn: vi.fn() }
  const host: SessionCleanupHost = {
    store: {
      tickets: { list: () => tickets },
      get: (key: string) => values.get(key) as never,
      set: (key: string, value: unknown) => { values.set(key, value as never) },
    } as unknown as SessionCleanupHost['store'],
    registry: { archivedSessionIds: archived, archiveSession: vi.fn(), unarchiveSession: vi.fn(), list: () => [] } as CleanupRegistry,
    machine: { sessionRetentionDays: reference(30), sessionCleanupIntervalMinutes: reference(60) },
    logger,
    remove,
    now: () => NOW,
  }
  return { cleanup: new SessionCleanup(host), values, remove, logger }
}

afterEach(() => { vi.useRealTimers() })

describe('archived Session cleanup', () => {
  it('deletes the worker Session of an ended ticket archived longer than the retention period', async () => {
    const { cleanup, values, remove } = harness([endedTicket('t1')], [worker('t1')])
    values.set(KV.sessions.archived(worker('t1')), NOW - 31 * DAY)
    await cleanup.sweep()
    expect(remove).toHaveBeenCalledWith(worker('t1'))
    expect(values.get(KV.sessions.removed(worker('t1')))).toBe(NOW)
  })
  it('keeps an archived Session inside the retention period and outside the archive set', async () => {
    const recent = harness([endedTicket('t1')], [worker('t1')])
    recent.values.set(KV.sessions.archived(worker('t1')), NOW - 29 * DAY)
    await recent.cleanup.sweep()
    expect(recent.remove).not.toHaveBeenCalled()

    const live = harness([endedTicket('t2')], [])
    live.values.set(KV.sessions.archived(worker('t2')), NOW - 31 * DAY)
    await live.cleanup.sweep()
    expect(live.remove).not.toHaveBeenCalled()
  })
  it('leaves a Session alone while its ticket still has undelivered replies or has not ended', async () => {
    const undelivered = harness([endedTicket('t1', { undelivered: ['m1'] })], [worker('t1')])
    undelivered.values.set(KV.sessions.archived(worker('t1')), NOW - 31 * DAY)
    await undelivered.cleanup.sweep()
    expect(undelivered.remove).not.toHaveBeenCalled()

    const running = harness([endedTicket('t2', { ended: undefined })], [worker('t2')])
    await running.cleanup.sweep()
    expect(running.remove).not.toHaveBeenCalled()
  })
  it('falls back to the ticket end time and retries a failed deletion on the next sweep', async () => {
    const fail = vi.fn(async () => ({ ok: false, reason: 'recycle-failed', message: 'bin is full' }))
    const { cleanup, values, remove, logger } = harness([endedTicket('t1')], [worker('t1')], { remove: fail })
    await cleanup.sweep()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(values.has(KV.sessions.removed(worker('t1')))).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not delete'), worker('t1'), 'bin is full')

    const succeed = vi.fn(async () => ({ ok: true }))
    ;(cleanup as unknown as { remove: SessionCleanupHost['remove'] }).remove = succeed
    await cleanup.sweep()
    expect(succeed).toHaveBeenCalledWith(worker('t1'))
    expect(values.get(KV.sessions.removed(worker('t1')))).toBe(NOW)
  })
  it('treats a Session that is already gone as removed and never tries it twice', async () => {
    const remove = vi.fn(async () => ({ ok: false, reason: 'not-found' }))
    const { cleanup, values } = harness([endedTicket('t1')], [worker('t1')], { remove })
    await cleanup.sweep()
    expect(values.get(KV.sessions.removed(worker('t1')))).toBe(NOW)
    await cleanup.sweep()
    expect(remove).toHaveBeenCalledTimes(1)
  })
  it('runs on its configured interval and stops when asked', async () => {
    vi.useFakeTimers({ now: NOW })
    const { cleanup, remove } = harness([endedTicket('t1')], [worker('t1')])
    cleanup.start()
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    expect(remove).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(remove).toHaveBeenCalledWith(worker('t1'))
    cleanup.stop()
    await vi.advanceTimersByTimeAsync(120 * 60_000)
    expect(remove).toHaveBeenCalledTimes(1)
  })
})
