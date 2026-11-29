/**
 * Removes the archived worker Sessions of ended tickets once their retention period has passed.
 *
 * Deleting a Session is not part of the official DSH API: the optional `dsh-session-delete` plugin performs it by
 * moving the Session log to the operating system recycle bin. The cleanup therefore loads that plugin dynamically and
 * treats a missing plugin as "unavailable": it logs why it cannot delete and tries again on the next sweep, but it never
 * removes Session files itself.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Ticket } from '../core/index.ts'
import { workerSessionId } from '../executor/dsh.ts'
import { KV } from '../kv.ts'
import type { Machine } from '../deployment.ts'
import type { Store } from './store.ts'

/** The part of `WorkspaceRegistry` cleanup uses; `dsh-session-delete` needs the rest of it. */
export interface CleanupRegistry {
  readonly archivedSessionIds: readonly string[]
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  list(): readonly { id: string; title?: string; sessionIds: readonly string[]; detachSession(sessionId: string): Promise<void> }[]
}

/** What one deletion attempt reported; `not-found` counts as done because there is nothing left to delete. */
export interface RemoveResult { ok: boolean; reason?: string; message?: string }
export type RemoveSession = (sessionId: string) => Promise<RemoveResult>

export interface SessionCleanupHost {
  readonly store: Pick<Store, 'tickets' | 'get' | 'set'>
  readonly registry: CleanupRegistry
  readonly machine: Pick<Machine, 'sessionRetentionDays' | 'sessionCleanupIntervalMinutes'>
  readonly logger: { warn(message: string, ...args: unknown[]): void }
  /** Deletes one Session; tests replace it, and the default loads the optional `dsh-session-delete` plugin. */
  readonly remove?: RemoveSession
  /** Clock used by tests; defaults to `Date.now`. */
  readonly now?: () => number
}

interface SessionDeleteModule {
  __test__?: {
    resolveDshHome?: () => string
    deleteSession?: (options: { home: string; sessionId: string; registry: CleanupRegistry }) => Promise<RemoveResult>
  }
}

/** Loads `dsh-session-delete` without making the optional plugin a build-time dependency. */
async function deleteWithPlugin(sessionId: string, registry: CleanupRegistry): Promise<RemoveResult> {
  let loaded: SessionDeleteModule
  try {
    const specifier: string = 'dsh-session-delete'
    loaded = await import(specifier) as SessionDeleteModule
  } catch (error) {
    return { ok: false, reason: 'unavailable', message: `dsh-session-delete is not installed: ${String(error)}` }
  }
  const api = loaded.__test__
  if (!api?.deleteSession) return { ok: false, reason: 'unavailable', message: 'dsh-session-delete exposes no deleteSession' }
  const home = api.resolveDshHome?.() ?? (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  try {
    return await api.deleteSession({ home, sessionId, registry })
  } catch (error) {
    return { ok: false, reason: 'delete-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Sweeps ended tickets whose worker Session is archived and whose archive timestamp is older than the configured
 * retention period. The first sweep happens one interval after `start()`, never during startup.
 */
export class SessionCleanup {
  private timer?: ReturnType<typeof setTimeout>
  private running?: Promise<void>
  private readonly remove: RemoveSession
  private readonly now: () => number
  constructor(private readonly host: SessionCleanupHost) {
    this.remove = host.remove ?? (sessionId => deleteWithPlugin(sessionId, host.registry))
    this.now = host.now ?? Date.now
  }

  /** Starts the periodic sweep; `stop()` cancels it. Safe to call twice. */
  start(): void {
    if (this.timer) return
    this.schedule()
  }
  /** Cancels the periodic sweep. A sweep already running is allowed to finish. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }
  private schedule(): void {
    const timer = this.timer = setTimeout(() => {
      this.timer = undefined
      void this.sweep().finally(() => this.schedule())
    }, this.intervalMs())
    timer.unref?.()
  }
  /** Reads the interval each time so a volatile configuration change needs no restart. */
  private intervalMs(): number {
    return this.host.machine.sessionCleanupIntervalMinutes.get() * 60_000
  }
  /** Deletes the Sessions whose archived time has passed; called by the timer and directly by tests. */
  async sweep(): Promise<void> {
    if (this.running) return this.running
    const running = this.running = this.sweepOnce()
      .catch(error => { this.host.logger.warn('dsh-superagent-yh session cleanup failed: %s', String(error)) })
      .finally(() => { this.running = undefined })
    return running
  }
  private async sweepOnce(): Promise<void> {
    const { store, registry } = this.host
    const retentionMs = this.host.machine.sessionRetentionDays.get() * 86_400_000
    const now = this.now()
    const archived = new Set<string>(registry.archivedSessionIds)
    for (const ticket of store.tickets.list()) {
      if (!expired(ticket, archived, store, now, retentionMs)) continue
      const sessionId = workerSessionId(ticket.id)
      const result = await this.remove(sessionId)
      if (result.ok || result.reason === 'not-found') {
        store.set(KV.sessions.removed(sessionId), now)
        continue
      }
      this.host.logger.warn('dsh-superagent-yh could not delete archived worker Session %s: %s', sessionId,
        result.message ?? result.reason ?? 'unknown reason')
    }
  }
}

/** Whether `ticket` has an archived worker Session whose retention period passed and no prior successful removal. */
function expired(ticket: Ticket, archived: ReadonlySet<string>, store: SessionCleanupHost['store'], now: number, retentionMs: number): boolean {
  if (!ticket.ended || ticket.undelivered.length > 0) return false
  const sessionId = workerSessionId(ticket.id)
  if (!archived.has(sessionId) || store.get(KV.sessions.removed(sessionId)) !== undefined) return false
  const archivedAt = store.get(KV.sessions.archived(sessionId)) ?? Date.parse(ticket.ended.at)
  return Number.isFinite(archivedAt) && now - archivedAt >= retentionMs
}
