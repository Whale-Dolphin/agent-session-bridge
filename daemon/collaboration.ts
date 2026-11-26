/**
 * Who may see and message whom across projects (projects on
 * this machine). Within a project, as before: free. Across, a grant from the account's settings
 * (`settings.collaboration`, written and signed by the app only), else the user is asked.
 *
 * Anything this cannot read for certain counts as no grant (Security): an entry not as described is
 * dropped, settings not read as the app's are none.
 */

import type { CollaborationAbility, CollaborationGrant, HarnessId } from '@agent-bridge/protocol'
import { testedTierOf } from '@/agent/harnessModes'

/** `settings.collaboration` as this machine takes it: projects only in step 1. */
export type CollaborationSettings = {
    projects: {
        /** By `<machineId>:<sessionId>`: what that session may reach. */
        sessions: Record<string, CollaborationGrant[]>
        /** By source project: what every session of it may reach. */
        sources: Record<string, CollaborationGrant[]>
        /** By target project: open to every project, to read or to message too. */
        open: Record<string, CollaborationAbility>
        /**
         * Target projects whose open messaging reaches their sessions that act without asking too
         * (actsUnasked: Execute, Auto, an agent's own mode, an agent that decides itself): a box of
         * its own (Security, 11-25).
         */
        openToExecute: string[]
    }
    /** Sessions (`<machineId>:<sessionId>`) asked every time, whatever the grants. */
    alwaysAsk: string[]
    /** How long a session may answer one that wrote to it under a grant without asking again. */
    replyWindowHours: 0 | 1 | 8 | 24
}

export const NO_COLLABORATION: CollaborationSettings = {
    projects: { sessions: table(), sources: table(), open: table(), openToExecute: [] },
    alwaysAsk: [],
    replyWindowHours: 24,
}

/** As sync rules are bounded (Security, 11-23): this many keys and grants at most, ids this long at most. */
const MAX_KEYS = 500
const MAX_GRANTS = 100
const MAX_ID = 200
const REPLY_WINDOWS = [0, 1, 8, 24] as const

/**
 * A table of ids with no fields of its own but those put in: a project named "constructor" or
 * "__proto__" is not found as every object's (Security, 11-25: one counted as open with no grant).
 */
function table<T>(): Record<string, T> {
    return Object.create(null) as Record<string, T>
}

/** A table's own entry for `key`, never a field every object has. */
function own<T>(of: Record<string, T>, key: string | null): T | undefined {
    return key !== null && Object.hasOwn(of, key) ? of[key] : undefined
}

function isId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID
}

function isAbility(value: unknown): value is CollaborationAbility {
    return value === 'read' || value === 'message'
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function grantsOf(value: unknown): Record<string, CollaborationGrant[]> {
    const out = table<CollaborationGrant[]>()
    if (!isObject(value)) return out
    for (const [key, list] of Object.entries(value).slice(0, MAX_KEYS)) {
        if (!isId(key) || !Array.isArray(list)) continue
        const grants = list.slice(0, MAX_GRANTS).filter((g): g is CollaborationGrant => isObject(g) && isId(g.target) && isAbility(g.ability))
        if (grants.length > 0) out[key] = grants.map(({ target, ability }) => ({ target, ability }))
    }
    return out
}

/** The collaboration part of the app's settings; what does not read as described is left out. */
export function collaborationOf(settings: unknown): CollaborationSettings {
    const value = isObject(settings) ? settings.collaboration : undefined
    if (!isObject(value)) return NO_COLLABORATION
    const projects = isObject(value.projects) ? value.projects : {}
    const open = table<CollaborationAbility>()
    if (isObject(projects.open)) {
        for (const [key, ability] of Object.entries(projects.open).slice(0, MAX_KEYS)) if (isId(key) && isAbility(ability)) open[key] = ability
    }
    const ids = (list: unknown) => (Array.isArray(list) ? list.slice(0, MAX_KEYS).filter(isId) : [])
    const hours = REPLY_WINDOWS.find((h) => h === value.replyWindowHours) ?? 24
    return {
        projects: { sessions: grantsOf(projects.sessions), sources: grantsOf(projects.sources), open, openToExecute: ids(projects.openToExecute) },
        alwaysAsk: ids(value.alwaysAsk),
        replyWindowHours: hours,
    }
}

const KNOWN_HARNESSES: ReadonlySet<string> = new Set<HarnessId>([
    'claude', 'codex', 'opencode', 'gemini', 'pi', 'kimi', 'copilot', 'grok', 'dsh', 'cursor', 'antigravity',
])

/**
 * [Security] Whether a session asks before it acts: tested tier ∈ {'read-only', 'asks'}.
 * Antigravity Auto (shown auto, tested full), Antigravity Default (tested auto), and untested
 * harnesses fail closed to `false` (count as acting unasked so open messaging asks first).
 */
export function asksBeforeActing(harness: string, permissionMode: string | undefined): boolean {
    if (!permissionMode || !KNOWN_HARNESSES.has(harness)) return false
    const tier = testedTierOf(harness as HarnessId, permissionMode)
    return tier === 'read-only' || tier === 'asks'
}

/** Whether `grant` allows `ability` (a message grant reads too). */
function covers(grant: CollaborationAbility, ability: CollaborationAbility): boolean {
    return grant === 'message' || ability === 'read'
}

export type AccessRequest = {
    ability: CollaborationAbility
    /** `<machineId>:<sessionId>` of the session asking. */
    from: string
    /** Its project; null: a Temporary session. */
    fromProject: string | null
    /** The project reached; null: a Temporary session's. */
    toProject: string | null
    /** The session written to, for a message: whether it acts without asking (asksBeforeActing). */
    to?: { key: string; actsUnasked: boolean }
}

/** How a request may go without asking: within its project, by a grant (to it or its project), or the target open. */
export type AccessBy = 'project' | 'grant' | 'open'

/**
 * How the request may go without asking; undefined: it asks. A Temporary session's side has no
 * grants (it is in no project); one asked every time is asked; open messaging does not reach an
 * Execute session unless that box says so (Security, 11-25).
 */
export function accessBy(settings: CollaborationSettings, request: AccessRequest): AccessBy | undefined {
    if (request.to && settings.alwaysAsk.includes(request.to.key)) return undefined
    if (request.fromProject !== null && request.fromProject === request.toProject) return 'project'
    if (request.toProject === null) return undefined
    const target = request.toProject
    const granted = (grants: CollaborationGrant[] | undefined) => grants?.some((g) => g.target === target && covers(g.ability, request.ability)) === true
    if (granted(own(settings.projects.sessions, request.from))) return 'grant'
    if (granted(own(settings.projects.sources, request.fromProject))) return 'grant'
    const open = own(settings.projects.open, target)
    if (!open || !covers(open, request.ability)) return undefined
    // Open to messages: not into a session that acts without asking (any project's agents would act through it), unless chosen.
    if (request.ability === 'message' && open === 'message' && request.to?.actsUnasked && !settings.projects.openToExecute.includes(target)) return undefined
    return 'open'
}

/** Whether the request may go without asking (accessBy). */
export function mayAccess(settings: CollaborationSettings, request: AccessRequest): boolean {
    return accessBy(settings, request) !== undefined
}
