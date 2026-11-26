/**
 * Sessions on this machine messaging each other through AgentBridge (the user, 2026-11-13): Claude
 * Code's own messages reach only a process that runs right now, and AgentBridge restarts sessions
 * (an account switch at a usage limit restarts all of them), so they kept missing each other. A
 * message goes into the target's queue on this machine, which outlives restarts: at once to an
 * agent that is free, into the running turn of a Claude or Codex agent that works (as what the
 * user types then), after the turn of another; a session that is not running is woken by the app
 * here (it holds the accounts). The holds the queue keeps for the user's own messages (after a
 * Resume or a restart) do not apply to these (registry.ts sendNextQueued, 11-17). This machine
 * only: machines do not command each other (audit H3).
 *
 * The target's agent reads who sent it, and that it is not the user's word. A sender is held to a
 * few messages at a time, so two agents answering each other cannot spend the user's quota on and on.
 */

import type { SessionInfo } from '@agent-bridge/protocol'
import type { SessionPeer } from './localProtocol'
import { quoted } from '@/ui/logRedaction'

export const MAX_SESSION_MESSAGE_CHARS = 20_000
const LIMIT = 10
const LIMIT_WINDOW_MS = 10 * 60_000

export const sessionTitle = (session: SessionInfo) => session.title?.trim() || 'Untitled session'

/** How long an ended session stays in list_sessions without `all` (11-23: it listed about 70, most long dead). */
export const RECENT_MS = 7 * 24 * 60 * 60_000

/**
 * The other sessions on this machine, as list_sessions shows them: those running, and those that
 * ended in the last week, newest first; every one with `all`.
 */
export function peersOf(sessions: SessionInfo[], selfId: string, { all = false, now = Date.now() } = {}): SessionPeer[] {
  return sessions
    .filter((s) => s.id !== selfId && (all || s.status !== 'ended' || now - s.updatedAt < RECENT_MS))
    .map((s) => ({ id: s.id, title: sessionTitle(s), harness: s.harness, cwd: s.cwd, running: s.status !== 'ended', status: s.status, updatedAt: s.updatedAt }))
}

/** The session `to` names: its id, or a title (any case) only one other session has. */
export function resolvePeer(sessions: SessionInfo[], selfId: string, to: string): SessionInfo {
  const wanted = to.trim()
  if (!wanted) throw new Error('Say which session: its id or its title (list_sessions shows them).')
  if (wanted === selfId) throw new Error('That is this session.')
  const byId = sessions.find((s) => s.id === wanted)
  if (byId) return byId
  const byTitle = sessions.filter((s) => s.id !== selfId && sessionTitle(s).toLowerCase() === wanted.toLowerCase())
  if (byTitle.length === 1) return byTitle[0]
  // Old ended sessions with the same title: the one that runs is meant (11-23).
  const running = byTitle.filter((s) => s.status !== 'ended')
  if (running.length === 1) return running[0]
  if (byTitle.length > 1) throw new Error(`${byTitle.length} sessions are called ${quoted(wanted)}: use the id of the one you mean (${byTitle.map((s) => s.id).join(', ')}).`)
  throw new Error(`No session here is called ${quoted(wanted)}. list_sessions shows the sessions on this machine.`)
}

/** What the target's agent is handed: who sent it, that it is not the user, and how to answer. */
export function sessionMessageText(from: SessionInfo, text: string): string {
  return `${sessionMessageHeader(from)}${text}`
}

/**
 * A message to a sub-session from the session that opened it (start_sub_session), with the same
 * header start and end (sessionMessagePrefixChars): its last reply each turn goes back on its own
 * (run.ts), so the agent is told not to send it with message_session too (a real Codex did, 11-25:
 * its parent got the reply twice).
 */
export function subSessionMessageText(from: SessionInfo, text: string): string {
  return `[A message from another AgentBridge session on this machine, "${sessionTitle(from)}" (session ${from.id}); not from the user. It opened this session as its sub-session: your last reply each turn goes back to it on its own, so do not send that with message_session; use message_session with to "${from.id}" only to ask it something before you finish.]\n\n${text}`
}

function sessionMessageHeader(from: SessionInfo): string {
  return `[A message from another AgentBridge session on this machine, "${sessionTitle(from)}" (session ${from.id}); not from the user. To answer, use message_session with to "${from.id}".]\n\n`
}

/** The header sessionMessageText put before `text`, or 0 when there is none (11-23). */
export function sessionMessagePrefixChars(text: string): number {
  if (!text.startsWith('[A message from another AgentBridge session ')) return 0
  const end = text.indexOf('.]\n\n')
  return end === -1 ? 0 : end + 4
}

/** How a declined message's sender is told (declinedNotice); the apps read it back by these words. */
export const DECLINED_PREFIX = 'Declined by the user (not delivered): '

/**
 * What a session is told when the user takes its message off another session's queue (11-23): that
 * it was not delivered, and its first line, so the agent knows which. None for such a notice itself:
 * declining one is not answered with another.
 */
export function declinedNotice(queuedText: string): string | undefined {
  const sent = queuedText.slice(sessionMessagePrefixChars(queuedText))
  if (sent.startsWith(DECLINED_PREFIX)) return undefined
  const first = sent.split('\n').find((line) => line.trim()) ?? ''
  return `${DECLINED_PREFIX}${first.length > 200 ? `${first.slice(0, 200)}…` : first}`
}

/**
 * Who sent a message another session handed over, kept with it in the transcript (meta), so the apps
 * can show it as that session's and not the user's: before 11-23 only the text's header said so and
 * meta claimed the app sent it. `prefixChars`: the header's length, which the apps leave out.
 */
export function sessionMessageMeta(
  text: string,
  from: SessionInfo | string | undefined,
  extra?: { subSessionReply?: import('@agent-bridge/protocol').SubSessionReplyMeta; extraPrefixChars?: number },
): Record<string, unknown> {
  if (from === undefined) return {}
  const session = typeof from === 'string' ? { sessionId: from, title: 'Untitled session' } : { sessionId: from.id, title: sessionTitle(from), harness: from.harness }
  const prefixChars = sessionMessagePrefixChars(text) + (extra?.extraPrefixChars ?? 0)
  return {
    sentFrom: 'agent-session-bridge',
    from: { kind: 'session', ...session },
    prefixChars,
    ...(extra?.subSessionReply ? { subSessionReply: extra.subSessionReply } : {}),
  }
}

/** At most LIMIT in any LIMIT_WINDOW_MS per key: one session's memory writes. Session messages have the pair brake instead (collaborationGate.ts). */
export class SessionMessageLimiter {
  private readonly sent = new Map<string, number[]>()

  /** At most `limit` in any `windowMs` per session (memory writes use one too: projectMemory.ts). */
  constructor(private readonly limit = LIMIT, private readonly windowMs = LIMIT_WINDOW_MS) {}

  /** Whether `sessionId` may send one more now, or when it may again. Counts nothing (record does). */
  check(sessionId: string, now = Date.now()): { ok: true } | { ok: false; retryInMs: number } {
    const recent = this.recent(sessionId, now)
    return recent.length >= this.limit ? { ok: false, retryInMs: this.windowMs - (now - recent[0]) } : { ok: true }
  }

  /** Counts one of `sessionId`'s messages: only once it is queued (a refused one costs nothing, 11-23). */
  record(sessionId: string, now = Date.now()): void {
    this.sent.set(sessionId, [...this.recent(sessionId, now), now])
  }

  private recent(sessionId: string, now: number): number[] {
    return (this.sent.get(sessionId) ?? []).filter((at) => now - at < this.windowMs)
  }
}
