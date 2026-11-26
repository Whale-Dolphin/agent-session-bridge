/**
 * The project boundary for what sessions see and send each other through AgentBridge: sessions, artifacts and messages within a project as before; across,
 * a grant (collaboration.ts), the user's once on a card (collaborationRequests.ts), or, for a
 * reply, the window a message under a grant opened. Every message between two sessions also counts
 * toward their brake: 20 between them in 30 minutes, the user saying nothing in either, and the
 * next waits on a card (the user, 11-25: the only limit on session messages).
 */

import type { ArtifactInfo, CollaborationRequest, SessionInfo } from '@agent-bridge/protocol'
import { accessBy, asksBeforeActing, mayAccess, type CollaborationSettings } from './collaboration'
import type { AskedFor, CollaborationRequests } from './collaborationRequests'

/** Messages between two sessions in BRAKE_WINDOW_MS, the user silent in both, before the next waits on a card. */
export const BRAKE_MESSAGES = 20
export const BRAKE_WINDOW_MS = 30 * 60_000
/** Replies to one message under a grant, without asking again (Security, 11-25). */
export const REPLIES_PER_MESSAGE = 3

export type GateDeps = {
    machineId: string
    sessions: () => SessionInfo[]
    /** A project's name; null: Temporary. */
    projectName: (projectId: string | null) => string
    settings: () => CollaborationSettings
    requests: CollaborationRequests
    now?: () => number
}

/** What a request comes to: it goes, it waits on a card, or it is refused (said to the agent). */
export type GateOutcome = { go: true } | { asked: CollaborationRequest } | { refused: string }

/**
 * A message that goes: whether it may wake its receiver (not one let in only by an open project:
 * Security, 11-25), and whether it opens its receiver a window to reply (one let in across projects
 * by a grant, an open project or the user's card; never a reply itself: no chain of replies).
 */
export type MessageGoes = { go: true; wakes: boolean; opensReply: boolean }

const REFUSED: Record<'too-many' | 'declined-recently', string> = {
    'too-many': 'Three requests of this session already wait for the user: try again once they are answered.',
    'declined-recently': 'The user declined this just now: it is not asked again for a few minutes.',
}

export class CollaborationGate {
    private readonly now: () => number
    /** By `<replier>\0<to>`: replies a session may send without asking, and until when. */
    private readonly replies = new Map<string, { until: number; left: number }>()
    /** By the pair (sorted ids): when each message between them went, since the user last spoke in either. */
    private readonly pairs = new Map<string, number[]>()

    constructor(private readonly deps: GateDeps) {
        this.now = deps.now ?? Date.now
    }

    private key(sessionId: string): string {
        return `${this.deps.machineId}:${sessionId}`
    }

    private projectOf(sessionId: string): string | null {
        return this.deps.sessions().find((s) => s.id === sessionId)?.projectId ?? null
    }

    /** An artifact's project: its own, else its session's; a note of none is in none. */
    artifactProject(artifact: ArtifactInfo): string | null {
        return artifact.projectId ?? (artifact.sessionId ? this.projectOf(artifact.sessionId) : null)
    }

    private reads(sessionId: string, toProject: string | null): boolean {
        return mayAccess(this.deps.settings(), { ability: 'read', from: this.key(sessionId), fromProject: this.projectOf(sessionId), toProject })
    }

    /** The sessions it may list without asking: its project's, and those of projects granted to it. */
    visibleSessions(sessionId: string): SessionInfo[] {
        return this.deps.sessions().filter((s) => s.id !== sessionId && this.reads(sessionId, s.projectId ?? null))
    }

    /** The names of the projects with sessions it does not see: to ask by name (list_sessions `project`). */
    otherProjects(sessionId: string): string[] {
        const seen = new Set(this.visibleSessions(sessionId).map((s) => s.projectId ?? null))
        seen.add(this.projectOf(sessionId))
        const others = new Set<string>()
        for (const s of this.deps.sessions()) if (s.projectId && !seen.has(s.projectId)) others.add(this.deps.projectName(s.projectId))
        return [...others].sort()
    }

    /** A project by its name or id, among those with sessions here; undefined when none is. */
    projectNamed(name: string): string | undefined {
        const ids = [...new Set(this.deps.sessions().map((s) => s.projectId).filter((p): p is string => typeof p === 'string'))]
        return ids.find((id) => id === name) ?? ids.find((id) => this.deps.projectName(id) === name)
    }

    /** The sessions of another project, to list: granted, allowed once on a card, or asked now. */
    listProject(sessionId: string, projectId: string): { sessions: SessionInfo[] } | Exclude<GateOutcome, { go: true }> {
        const sessions = () => ({ sessions: this.deps.sessions().filter((s) => s.id !== sessionId && (s.projectId ?? null) === projectId) })
        if (this.reads(sessionId, projectId)) return sessions()
        const asked: AskedFor = { ability: 'read', call: 'list_sessions', target: { projectId, name: this.deps.projectName(projectId) } }
        if (this.deps.requests.takeOnce(sessionId, asked)) return sessions()
        return this.card(sessionId, asked)
    }

    /** The artifacts it may list: its project's and those granted to it (others' it asks for one by one). */
    visibleArtifacts(sessionId: string, artifacts: ArtifactInfo[]): ArtifactInfo[] {
        return artifacts.filter((a) => this.reads(sessionId, this.artifactProject(a)))
    }

    /** Another project's artifacts, to list: granted, allowed once on a card, or asked now. */
    listProjectArtifacts(sessionId: string, projectId: string, artifacts: ArtifactInfo[]): { artifacts: ArtifactInfo[] } | Exclude<GateOutcome, { go: true }> {
        const theirs = () => ({ artifacts: artifacts.filter((a) => this.artifactProject(a) === projectId) })
        if (this.reads(sessionId, projectId)) return theirs()
        const asked: AskedFor = { ability: 'read', call: 'list_artifacts', target: { projectId, name: this.deps.projectName(projectId) } }
        if (this.deps.requests.takeOnce(sessionId, asked)) return theirs()
        return this.card(sessionId, asked)
    }

    /** Reading one artifact of another project: granted, allowed once, or asked now. */
    readArtifact(sessionId: string, artifact: ArtifactInfo): GateOutcome {
        const toProject = this.artifactProject(artifact)
        if (this.reads(sessionId, toProject)) return { go: true }
        const asked: AskedFor = { ability: 'read', call: 'read_artifact', target: { projectId: toProject, name: this.deps.projectName(toProject) }, artifact: { id: artifact.id, title: artifact.title } }
        if (this.deps.requests.takeOnce(sessionId, asked)) return { go: true }
        return this.card(sessionId, asked)
    }

    /**
     * A message to another session: within its project, under a grant, or a reply in its window, it
     * goes (the brake permitting); otherwise it waits on a card with its whole text, which goes as it
     * is once allowed (deliverAllowed).
     */
    message(sessionId: string, target: SessionInfo, text: string): MessageGoes | Exclude<GateOutcome, { go: true }> {
        const toProject = target.projectId ?? null
        const askedFor: AskedFor = { ability: 'message', call: 'message_session', target: { projectId: toProject, name: this.deps.projectName(toProject) }, to: { sessionId: target.id, title: target.title ?? target.id.slice(0, 8) }, text }
        // A session and its sub-session: no card for its project, no brake and no limit on their rounds,
        // as a subagent of its own (the user, 11-25: 「不用管啊」 to a 100-round fuse).
        if (this.isSubPair(sessionId, target)) {
            // One the user set to always ask about is asked about, its sub-session's too (Security, 11-25).
            if (this.deps.settings().alwaysAsk.includes(this.key(target.id))) return this.card(sessionId, askedFor)
            return { go: true, wakes: true, opensReply: false }
        }
        const actsUnasked = !asksBeforeActing(target.harness, target.permissionMode)
        const by = accessBy(this.deps.settings(), { ability: 'message', from: this.key(sessionId), fromProject: this.projectOf(sessionId), toProject, to: { key: this.key(target.id), actsUnasked } })
        const reply = by === undefined && this.takeReply(sessionId, target.id)
        if (by === undefined && !reply) return this.card(sessionId, askedFor)
        if (this.braked(sessionId, target.id)) return this.card(sessionId, { ...askedFor, reason: 'brake' })
        return { go: true, wakes: by !== 'open', opensReply: by === 'grant' || by === 'open' }
    }

    /**
     * A message went from `from` to `to`: counted toward their brake; `opensReply` (MessageGoes, or
     * the user's card), it opens `to` a window to answer `from` without asking: only `from`, a few
     * times, within the hours chosen.
     */
    delivered(from: string, to: string, opensReply: boolean): void {
        const pair = pairOf(from, to)
        // A session and its sub-session: not counted (no brake between them).
        if (this.isSubPair(from, this.deps.sessions().find((s) => s.id === to))) return
        this.pairs.set(pair, [...(this.pairs.get(pair) ?? []).filter((t) => t > this.now() - BRAKE_WINDOW_MS), this.now()])
        const hours = this.deps.settings().replyWindowHours
        if (opensReply && hours > 0) this.replies.set(`${to}\0${from}`, { until: this.now() + hours * 3_600_000, left: REPLIES_PER_MESSAGE })
    }

    /** The user spoke in this session: its pairs' brakes start over. */
    userSpoke(sessionId: string): void {
        for (const pair of this.pairs.keys()) if (pair.split('\0').includes(sessionId)) this.pairs.delete(pair)
    }

    /** The user let these two go on (the brake's card): their count starts over. */
    release(a: string, b: string): void {
        this.pairs.delete(pairOf(a, b))
    }

    /** Whether one of them opened the other (start_sub_session). */
    private isSubPair(sessionId: string, other: SessionInfo | undefined): boolean {
        if (!other) return false
        return other.parentId === sessionId || this.deps.sessions().find((s) => s.id === sessionId)?.parentId === other.id
    }

    private braked(a: string, b: string): boolean {
        const recent = (this.pairs.get(pairOf(a, b)) ?? []).filter((t) => t > this.now() - BRAKE_WINDOW_MS)
        return recent.length >= BRAKE_MESSAGES
    }

    private takeReply(from: string, to: string): boolean {
        if (this.deps.settings().alwaysAsk.includes(this.key(to))) return false
        const window = this.replies.get(`${from}\0${to}`)
        if (!window || window.until <= this.now() || window.left <= 0) return false
        window.left -= 1
        return true
    }

    private card(sessionId: string, asked: AskedFor): { asked: CollaborationRequest } | { refused: string } {
        const outcome = this.deps.requests.ask(sessionId, asked, this.projectOf(sessionId))
        return 'asked' in outcome ? outcome : { refused: REFUSED[outcome.refused] }
    }
}

function pairOf(a: string, b: string): string {
    return [a, b].sort().join('\0')
}
