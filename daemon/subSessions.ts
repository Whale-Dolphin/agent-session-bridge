/**
 * Sub-sessions: sessions an agent opens itself (start_sub_session), on this machine, in its
 * session's project and folder, nested under it.
 *
 * [Security] Tier-based cap: a sub-session's CLI-internal tested tier may never exceed its
 * parent's tested tier (`testedTierOf(child) <= testedTierOf(parent)`).
 */

import type { AgentMode, HarnessId, SessionPermissionMode, SubSessionReplyMeta, UsageLimited } from '@agent-bridge/protocol'
import { resolveDefaultMode, type DefaultModeContext } from '@/agent/defaultMode'
import { autoModeOf, modesFor, testedTierOf, tierRank } from '@/agent/harnessModes'

/** Sub-sessions of one session running at once. */
export const MAX_RUNNING_SUB_SESSIONS = 4
/** Sub-sessions one session may start in an hour: no loop of start, end, start burns the user's quota (Security, 11-25). */
export const SUB_SESSION_STARTS_PER_HOUR = 20

/** Fixed refusal line when the child harness has no mode as strict as the parent's tested tier (brief §7). */
export const SUB_SESSION_NO_ALLOWED_MODE = "This agent has no permission mode as strict as the parent session's."

export type SubSessionParent = {
    harness: HarnessId
    permissionMode: SessionPermissionMode
    modes?: readonly AgentMode[]
}

/**
 * [Security] The loosest mode in `childModes` whose CLI-internal tested tier is <= the parent's
 * tested tier (`modeCeiling`). Prefers the harness's auto-flag mode, then `default`, within that
 * loosest eligible tested tier. Returns `undefined` when no mode in `childModes` fits (caller
 * refuses with SUB_SESSION_NO_ALLOWED_MODE).
 *
 * Unknown/unlisted parent mode fails closed to `read-only` so a missing mode never widens a child.
 */
export function subSessionMode(
    parent: SubSessionParent,
    childHarness: HarnessId,
    childModes: readonly AgentMode[] = modesFor(childHarness, undefined, { canRunAgyAuto: true }),
): SessionPermissionMode | undefined {
    const parentCatalog = parent.modes ?? modesFor(parent.harness, undefined, { canRunAgyAuto: true })
    const parentKnown = parentCatalog.some((m) => m.id === parent.permissionMode)
    const parentRank = parentKnown
        ? tierRank(testedTierOf(parent.harness, parent.permissionMode))
        : tierRank('read-only')
    const eligible = childModes.filter((m) => tierRank(testedTierOf(childHarness, m.id)) <= parentRank)
    if (eligible.length === 0) return undefined
    const maxRank = Math.max(...eligible.map((m) => tierRank(testedTierOf(childHarness, m.id))))
    const top = eligible.filter((m) => tierRank(testedTierOf(childHarness, m.id)) === maxRank)
    const auto = autoModeOf(top)
    if (auto) return auto.id
    return top.find((m) => m.id === 'default')?.id ?? top[0]!.id
}

/**
 * [Security] Whether a sub-session on `harness` may run in `mode` under `ceiling` (subSessionMode):
 * `testedTierOf(harness, mode) <= testedTierOf(harness, ceiling)`.
 */
export function mayRunIn(harness: HarnessId, mode: SessionPermissionMode, ceiling: SessionPermissionMode): boolean {
    return tierRank(testedTierOf(harness, mode)) <= tierRank(testedTierOf(harness, ceiling))
}

export type PickedSubSessionMode =
    | { ok: true; mode: SessionPermissionMode; ceiling: SessionPermissionMode; unavailableSettingsMode?: string }
    | { ok: false; reason: string }

/**
 * Resolves a new sub-session's starting mode (brief §7):
 * 1. Parent's `mode` argument (must be listed in `childModes`) -> else §5 default order.
 * 2. Capped to `subSessionMode(parent, childHarness, childModes)` (tested tier <= parent's).
 * 3. Refused with SUB_SESSION_NO_ALLOWED_MODE when no mode of `childHarness` fits.
 */
export function pickSubSessionMode(
    parent: SubSessionParent,
    childHarness: HarnessId,
    childModes: readonly AgentMode[],
    requestedMode?: string,
    defaultCtx?: DefaultModeContext,
): PickedSubSessionMode {
    const ceiling = subSessionMode(parent, childHarness, childModes)
    if (!ceiling) return { ok: false, reason: SUB_SESSION_NO_ALLOWED_MODE }

    let desired: string
    let unavailableSettingsMode: string | undefined
    if (requestedMode !== undefined && requestedMode !== '') {
        if (!childModes.some((m) => m.id === requestedMode)) {
            return { ok: false, reason: `Unknown permission mode "${requestedMode}" for ${childHarness}.` }
        }
        desired = requestedMode
    } else {
        const resolved = resolveDefaultMode(childHarness, childModes, defaultCtx)
        desired = resolved.mode
        unavailableSettingsMode = resolved.unavailableSettingsMode
    }

    const mode = mayRunIn(childHarness, desired, ceiling) ? desired : ceiling
    return {
        ok: true,
        mode,
        ceiling,
        ...(unavailableSettingsMode ? { unavailableSettingsMode } : {}),
    }
}

export type SubSessionResult = {
    text: string
    /** Length of the lead sentence before the reply body (added to sender header length for `meta.prefixChars`). */
    leadChars: number
    meta: SubSessionReplyMeta
}

/**
 * What its parent is told when a sub-session's turn ends (Visual's brief v3, protocol 0.126.0):
 * returns text, `leadChars` (for `meta.prefixChars`), and structured `meta.subSessionReply`.
 */
export function subSessionResult(status: 'completed' | 'cancelled' | 'failed' | string, reply: string | undefined, max: number): SubSessionResult {
    const how = status === 'completed' ? 'finished its turn' : status === 'cancelled' ? 'was stopped' : 'ended its turn with an error'
    if (!reply) {
        const text = `Your sub-session ${how}, with no reply.`
        return { text, leadChars: text.length, meta: { ended: 'no-reply' } }
    }
    const ended: SubSessionReplyMeta['ended'] = status === 'completed' ? 'finished' : status === 'cancelled' ? 'stopped' : 'error'
    const head = `Your sub-session ${how}. Its last reply:\n\n`
    const room = max - head.length
    const body = reply.length > room ? `${reply.slice(0, room - 40)}\n\n[… cut: the rest is in that session]` : reply
    return { text: head + body, leadChars: head.length, meta: { ended } }
}

/** Plain text wrapper over `subSessionResult`. */
export function subSessionResultText(status: 'completed' | 'cancelled' | 'failed' | string, reply: string | undefined, max: number): string {
    return subSessionResult(status, reply, max).text
}

/**
 * What its parent is told when a sub-session stops at its account's usage limit (Main, 11-25;
 * updated in 0.6.29 §8 for daemon-initiated account moves).
 */
export function subSessionLimitText(
    agentName: string,
    limited: Pick<UsageLimited, 'resetsAt' | 'window'>,
    otherAccount: boolean,
    daemonMove: boolean | 'moved' | 'failed' | 'none' = false,
): string {
    const window = limited.window ? ` (its ${limited.window} window)` : ''
    const resets = limited.resetsAt ? `, which resets at ${new Date(limited.resetsAt).toISOString()}` : ''
    if (daemonMove === true || daemonMove === 'moved') {
        return `Your sub-session stopped at its account's usage limit${window}${resets}. AgentBridge moved it to another ${agentName} account set up here and continued its turn.`
    }
    if (daemonMove === 'failed') {
        return `Your sub-session stopped at its account's usage limit${window}${resets}. AgentBridge tried to move it to another ${agentName} account set up here, but the move failed, so it waits: message it to go on once the limit resets, or end it.`
    }
    const next = otherAccount
        ? `Another ${agentName} account is set up here: while the AgentBridge app is open, it moves there and goes on by itself; otherwise it waits`
        : `No other ${agentName} account is set up here to move it to, so it waits`
    return `Your sub-session stopped at its account's usage limit${window}${resets}. ${next}: message it to go on once the limit resets, or end it.`
}
