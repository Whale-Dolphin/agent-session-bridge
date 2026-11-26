/**
 * The session tools (daemon/sessionMessages.ts): one definition for every harness, the in-process
 * MCP server (Claude) and the stdio bridge (Codex, ACP agents) alike. Before, only Claude had them,
 * while every message told its reader to answer with message_session (11-23).
 */
import { z } from 'zod';

export const LIST_SESSIONS_TOOL = {
    name: 'list_sessions',
    title: 'List AgentBridge Sessions',
    description: "List the other AgentBridge sessions of this session's project on this machine: id, title, agent, state, folder. Those running and those that ended in the last week, newest first; `all: true` for every one. The other projects are named at the end: `project` lists one of them, which the user is asked to allow the first time. Use it to find the session to message with message_session.",
    inputSchema: {
        all: z.boolean().optional().describe('Also the sessions that ended more than a week ago'),
        project: z.string().optional().describe("Another project's sessions, by its name as listed under Other projects"),
    },
} as const;

export const MESSAGE_SESSION_TOOL = {
    name: 'message_session',
    title: 'Message a AgentBridge Session',
    description: "Send a message to another AgentBridge session on this machine (`to`: its id, or its exact title from list_sessions). It goes through AgentBridge, so it reaches that session even while it restarts; one asleep is woken for it, one the user ended waits until it is resumed. Its agent sees the message as coming from this session, not from the user, and can answer with message_session. A session in another project gets it once the user allows it (asked in this session; you are told). Only sessions on this machine.",
    inputSchema: {
        to: z.string().describe('The id of the session, or its title (list_sessions shows both)'),
        text: z.string().describe('The message'),
    },
} as const;

export type MessageSessionArgs = { to: string; text: string };

export const START_SUB_SESSION_TOOL = {
    name: 'start_sub_session',
    title: 'Start a AgentBridge Sub-session',
    description: "Open a sub-session: another agent on this machine (Claude Code, Codex, Antigravity…: sub_session_agents lists them, with their modes and models), in this session's project and folder, working on `task`. Use it as you would a subagent of your own, for work another agent does better or alongside you; the user is not asked. It runs in this session's permission mode or a stricter one, shows under this session, and ends when this session ends. Each time its turn ends you get its last reply as a message from it (not from the user); message it with message_session to go on. A sub-session cannot open sub-sessions of its own, and at most 4 run at once.",
    inputSchema: {
        harness: z.string().describe('The agent, by its id as sub_session_agents lists it (claude, codex, antigravity…)'),
        task: z.string().describe('What it should do: its first message, complete on its own (it does not see this conversation)'),
        mode: z.string().optional().describe('A permission mode id it offers (sub_session_agents); its default (capped to this session) otherwise'),
        model: z.string().optional().describe('A model it offers (sub_session_agents); its default otherwise'),
        effort: z.string().optional().describe('A thinking level it offers (sub_session_agents)'),
        title: z.string().optional().describe('A short title for it; one is made from this session\'s otherwise'),
    },
} as const;

export type StartSubSessionArgs = { harness: string; task: string; mode?: string; model?: string; effort?: string; title?: string };

export const SUB_SESSION_AGENTS_TOOL = {
    name: 'sub_session_agents',
    title: 'List Agents for Sub-sessions',
    description: 'The agents installed on this machine that start_sub_session can open, each with the permission modes, models and thinking levels it offers.',
    inputSchema: {},
} as const;

/**
 * start_sub_session's answer. The apps read the child's id from it, for the sub-session row in the
 * parent's chat (Visual's brief v3, 11-25): `Started sub-session "<title>" (session <id>, …`. Kept
 * word for word (sessionTools.test.ts).
 */
export function startedSubSessionText(session: { id: string; title: string; harness: string; permissionMode: string }): string {
    return `Started sub-session "${session.title}" (session ${session.id}, ${session.harness}, mode ${session.permissionMode}). It has your task now; you get its last reply each time its turn ends. Message it with message_session to "${session.id}".`;
}
