/**
 * AgentBridge' MCP server
 * Provides AgentBridge-specific tools including chat session title management
 *
 * Uses stateless StreamableHTTP: each request gets a fresh McpServer + transport.
 * This is required by MCP SDK >=1.27 which rejects reuse of an already-connected transport.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AddressInfo } from "node:net";
import { z } from "zod";
import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import type { QueueWait, SessionPeer } from "@/daemon/localProtocol";
import { randomUUID } from "node:crypto";
import { buildArtifactRequest, describeArtifact, describeArtifactList, LIST_ARTIFACTS_TOOL, PUBLISH_ARTIFACT_TOOL, READ_ARTIFACT_TOOL, type PublishArtifactArgs, type ReadArtifactArgs } from "./artifactTool";
import { LIST_SESSIONS_TOOL, MESSAGE_SESSION_TOOL, START_SUB_SESSION_TOOL, SUB_SESSION_AGENTS_TOOL, startedSubSessionText, type MessageSessionArgs, type StartSubSessionArgs } from "./sessionTools";
import { describeMemoryEntry, describeMemoryList, MEMORY_READ_TOOL, MEMORY_WRITE_TOOL, memorySaveRequest, type MemoryReadArgs, type MemoryWriteArgs } from "./memoryTools";

type ToolText = { content: Array<{ type: 'text'; text: string }>; isError: boolean };

type SessionTools = { list: (args: { all?: boolean; project?: string }) => Promise<ToolText>; message: (args: { to: string; text: string }) => Promise<ToolText>; start: (args: StartSubSessionArgs) => Promise<ToolText>; agents: () => Promise<ToolText> }

type MemoryTools = { read: (args: MemoryReadArgs) => Promise<ToolText>; write: (args: MemoryWriteArgs) => Promise<ToolText> }

function createMcpServer(
    handler: (title: string) => Promise<{ success: boolean; error?: string }>,
    publish: (args: PublishArtifactArgs) => Promise<ToolText>,
    read: (args: ReadArtifactArgs | { project?: string }) => Promise<ToolText>,
    sessions: SessionTools,
    memory: MemoryTools,
): McpServer {
    const mcp = new McpServer({
        name: "AgentBridge",
        version: "1.0.0",
    });

    mcp.registerTool('change_title', {
        description: 'Change the title of the current chat session',
        title: 'Change Chat Title',
        inputSchema: {
            title: z.string().describe('The new title for the chat session'),
        },
    }, async (args) => {
        const response = await handler(args.title);
        logger.debug('[agentBridgeMCP] Response:', response);

        if (response.success) {
            return {
                content: [
                    {
                        type: 'text',
                        text: `Successfully changed chat title to: "${args.title}"`,
                    },
                ],
                isError: false,
            };
        } else {
            return {
                content: [
                    {
                        type: 'text',
                        text: `Failed to change chat title: ${response.error || 'Unknown error'}`,
                    },
                ],
                isError: true,
            };
        }
    });

    mcp.registerTool(PUBLISH_ARTIFACT_TOOL.name, {
        description: PUBLISH_ARTIFACT_TOOL.description,
        title: PUBLISH_ARTIFACT_TOOL.title,
        inputSchema: PUBLISH_ARTIFACT_TOOL.inputSchema,
    }, (args) => publish(args as PublishArtifactArgs));

    mcp.registerTool(LIST_ARTIFACTS_TOOL.name, {
        description: LIST_ARTIFACTS_TOOL.description,
        title: LIST_ARTIFACTS_TOOL.title,
        inputSchema: LIST_ARTIFACTS_TOOL.inputSchema,
    }, (args) => read((args ?? {}) as { project?: string }));

    mcp.registerTool(READ_ARTIFACT_TOOL.name, {
        description: READ_ARTIFACT_TOOL.description,
        title: READ_ARTIFACT_TOOL.title,
        inputSchema: READ_ARTIFACT_TOOL.inputSchema,
    }, (args) => read(args as ReadArtifactArgs));

    // Sessions on this machine talking to each other (daemon/sessionMessages.ts).
    mcp.registerTool(LIST_SESSIONS_TOOL.name, {
        description: LIST_SESSIONS_TOOL.description,
        title: LIST_SESSIONS_TOOL.title,
        inputSchema: LIST_SESSIONS_TOOL.inputSchema,
    }, (args) => sessions.list(args as { all?: boolean; project?: string }));

    mcp.registerTool(MESSAGE_SESSION_TOOL.name, {
        description: MESSAGE_SESSION_TOOL.description,
        title: MESSAGE_SESSION_TOOL.title,
        inputSchema: MESSAGE_SESSION_TOOL.inputSchema,
    }, (args) => sessions.message(args as MessageSessionArgs));

    // Sub-sessions its agent opens (daemon/subSessions.ts).
    mcp.registerTool(START_SUB_SESSION_TOOL.name, {
        description: START_SUB_SESSION_TOOL.description,
        title: START_SUB_SESSION_TOOL.title,
        inputSchema: START_SUB_SESSION_TOOL.inputSchema,
    }, (args) => sessions.start(args as StartSubSessionArgs));

    mcp.registerTool(SUB_SESSION_AGENTS_TOOL.name, {
        description: SUB_SESSION_AGENTS_TOOL.description,
        title: SUB_SESSION_AGENTS_TOOL.title,
        inputSchema: SUB_SESSION_AGENTS_TOOL.inputSchema,
    }, () => sessions.agents());

    // The project's memory, shared by every agent in it (daemon/projectMemory.ts).
    mcp.registerTool(MEMORY_READ_TOOL.name, {
        description: MEMORY_READ_TOOL.description,
        title: MEMORY_READ_TOOL.title,
        inputSchema: MEMORY_READ_TOOL.inputSchema,
    }, (args) => memory.read(args as MemoryReadArgs));

    mcp.registerTool(MEMORY_WRITE_TOOL.name, {
        description: MEMORY_WRITE_TOOL.description,
        title: MEMORY_WRITE_TOOL.title,
        inputSchema: MEMORY_WRITE_TOOL.inputSchema,
    }, (args) => memory.write(args as MemoryWriteArgs));

    return mcp;
}

/** A listed session's state, and for an ended one how long ago it last ran. */
function peerState(peer: SessionPeer): string {
    if (peer.running) return peer.status && peer.status !== 'ended' ? peer.status : 'running';
    if (!peer.updatedAt) return 'not running';
    const hours = Math.max(1, Math.round((Date.now() - peer.updatedAt) / 3_600_000));
    return `not running, last ${hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`} ago`;
}

/** What a queued message waits for, as its sender is told (registry.queueWait). */
const QUEUED_WHY: Record<QueueWait, string> = {
    'working': 'its agent is working and gets it when that turn ends.',
    'busy': 'it waits until its agent is free (a question, a permission or a subagent first).',
    'not-attached': 'its process is starting again; it gets the message once it is back.',
    'in-terminal': 'the user has it open in a terminal; it gets the message once it is back in AgentBridge.',
    'usage-limit': 'its account hit a usage limit; the message waits until that is over or the account changes.',
    'stopping': 'it is being stopped; the message waits in its queue.',
    'ended': 'it waits in its queue until the session runs again.',
    'asleep': 'it is asleep; AgentBridge is waking it, and it gets the message once it runs.',
    'woken': 'it was asleep; AgentBridge woke it, and it gets the message now.',
    'open-elsewhere': 'its conversation is open in another Claude Code (a terminal); it gets the message once that is closed.',
    'cannot-check': 'AgentBridge could not yet tell whether its conversation is open elsewhere; it tries again shortly.',
    'archived': 'it is archived; it gets the message once the user opens it again.',
    'keys': 'what it needs to start is not on this machine yet; it gets the message once AgentBridge on the Mac hands that over.',
    'wake-failed': 'it could not be woken; it gets the message once it runs again.',
    'approval': 'it is in another project, so it goes once the user allows it, asked in this session; you are told what they decide.',
    'brake': 'you two wrote each other many times with the user saying nothing; it goes once the user lets you go on, asked in this session.',
};

export async function startMcpServer(client: ApiSessionClient) {
    logger.debug(`[agentBridgeMCP] server:start sessionId=${client.sessionId}`);

    const handler = async (title: string) => {
        logger.debug(`[agentBridgeMCP] Changing title (${title.length} chars)`);
        try {
            client.sendClaudeSessionMessage({
                type: 'summary',
                summary: title,
                leafUuid: randomUUID()
            });
            return { success: true };
        } catch (error) {
            return { success: false, error: String(error) };
        }
    };

    const publish = async (args: PublishArtifactArgs): Promise<ToolText> => {
        const fail = (text: string): ToolText => ({ content: [{ type: 'text', text }], isError: true });
        let request;
        try {
            request = buildArtifactRequest(args, process.cwd());
        } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
        }
        const reply = await client.publishArtifact(request);
        if (!reply.ok) return fail(`Could not publish: ${reply.error}`);
        const { artifact } = reply;
        // Merged with edits others made meanwhile: the latest is not the session's own text.
        const merged = reply.merged
            ? ` It was merged with changes made meanwhile, so it is not exactly your text: read version ${artifact.version} with read_artifact before changing it again, and pass base_version ${artifact.version}.`
            : '';
        return {
            content: [{ type: 'text', text: `Published "${artifact.title}" (artifact_id: ${artifact.id}, version ${artifact.version}).${merged} The user can open it in AgentBridge. Pass this artifact_id to publish a new version.` }],
            isError: false,
        };
    };

    // read_artifact with an id; list_artifacts without, this project's or another's by name (on the user's card the first time).
    const read = async (args: ReadArtifactArgs | { project?: string }): Promise<ToolText> => {
        const reply = await client.readArtifact('artifact_id' in args ? { artifactId: args.artifact_id, version: args.version } : args.project ? { project: args.project } : {});
        if (!reply.ok) return { content: [{ type: 'text', text: `Could not read: ${reply.error}` }], isError: true };
        const text = 'artifacts' in reply ? describeArtifactList(reply.artifacts) : describeArtifact(reply.artifact, reply.content);
        return { content: [{ type: 'text', text }], isError: false };
    };

    const toolText = (text: string, isError = false): ToolText => ({ content: [{ type: 'text', text }], isError });
    const sessions: SessionTools = {
        list: async ({ all, project }) => {
            const answer = await client.listSessions({ all: all === true, ...(project ? { project } : {}) });
            // A daemon from before (an upgrade under way) answers the sessions alone.
            const reply = Array.isArray(answer) ? { peers: answer as SessionPeer[], otherProjects: [] as string[] } : answer;
            if ('error' in reply) return toolText(`Could not list the sessions: ${reply.error}`, true);
            if ('waiting' in reply) return toolText(reply.waiting);
            const others = reply.otherProjects.length > 0 ? `\n\nOther projects (list one with \`project\`; the user is asked the first time): ${reply.otherProjects.join(', ')}` : '';
            if (reply.peers.length === 0) return toolText(`${project ? `No session of "${project}" to list.` : all ? 'No other AgentBridge session of this project.' : 'No other AgentBridge session of this project ran in the last week (all: true lists older ones).'}${others}`);
            return toolText(`${reply.peers.map((p) => `- "${p.title}" (id ${p.id}, ${p.harness}, ${peerState(p)}) in ${p.cwd}`).join('\n')}${others}`);
        },
        message: async ({ to, text }) => {
            const reply = await client.messageSession({ to, text });
            if (!reply.ok) return toolText(`Not sent: ${reply.error}`, true);
            const who = `"${reply.to.title}" (session ${reply.to.id})`;
            if (reply.outcome === 'delivered') return toolText(`Delivered to ${who}: its agent has it now (a working one at its next step).`);
            if (reply.outcome === 'queued') return toolText(`Queued for ${who}: ${QUEUED_WHY[reply.why ?? 'working']}`);
            return toolText(`${who} is not running: the user ended it, so the message waits in its queue until the user resumes it.`);
        },
        start: async (args) => {
            const reply = await client.startSubSession(args);
            if (!reply.ok) return toolText(`Not started: ${reply.error}`, true);
            return toolText(startedSubSessionText(reply.session));
        },
        agents: async () => {
            const reply = await client.subSessionAgents();
            if (!reply.ok) return toolText(`Could not list them: ${reply.error}`, true);
            if (reply.agents.length === 0) return toolText('No agent for a sub-session is installed on this machine.');
            return toolText(reply.agents.map((a) => {
                const modes = a.modes && a.modes.length > 0
                    ? `; modes ${a.modes.map((m) => `${m.id} (${m.name}, ${m.tier}${m.auto ? ', auto' : ''})`).join(', ')}`
                    : '';
                const models = a.models.length > 0 ? a.models.map((m) => `${m.id}${m.id === a.defaultModel ? ' (default)' : ''}`).join(', ') : 'its own default';
                return `- ${a.harness} (${a.name}): models ${models}${modes}${a.efforts.length > 0 ? `; levels ${a.efforts.join(', ')}` : ''}`;
            }).join('\n'));
        },
    };

    const memory: MemoryTools = {
        read: async ({ name, personal }) => {
            const reply = await client.memoryRead({ ...(name ? { name } : {}), ...(personal ? { personal: true } : {}) });
            if (!reply.ok) return toolText(`Could not read the memory: ${reply.error}`, true);
            return toolText('entry' in reply ? describeMemoryEntry(reply.entry, reply.personal) : describeMemoryList(reply.entries, reply.personal));
        },
        write: async (args) => {
            const reply = await client.memoryWrite(memorySaveRequest(args));
            if (!reply.ok) return toolText(`Not saved: ${reply.error}`, true);
            return toolText(`Saved "${reply.entry.title}" as ${reply.entry.name}, version ${reply.entry.version}. Every session and agent in this project can read it now.`);
        },
    };

    const server = createServer(async (req, res) => {
        const mcp = createMcpServer(handler, publish, read, sessions, memory);
        try {
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined
            });
            await mcp.connect(transport);
            await transport.handleRequest(req, res);
            res.on('close', () => {
                transport.close();
                mcp.close();
            });
        } catch (error) {
            logger.error("Error handling request:", error);
            if (!res.headersSent) {
                res.writeHead(500).end();
            }
            mcp.close();
        }
    });

    const baseUrl = await new Promise<URL>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo;
            resolve(new URL(`http://127.0.0.1:${addr.port}`));
        });
    });

    logger.debug(`[agentBridgeMCP] server:ready sessionId=${client.sessionId} url=${baseUrl.toString()}`);

    return {
        url: baseUrl.toString(),
        toolNames: ['change_title', PUBLISH_ARTIFACT_TOOL.name, LIST_ARTIFACTS_TOOL.name, READ_ARTIFACT_TOOL.name, LIST_SESSIONS_TOOL.name, MESSAGE_SESSION_TOOL.name, START_SUB_SESSION_TOOL.name, SUB_SESSION_AGENTS_TOOL.name, MEMORY_READ_TOOL.name, MEMORY_WRITE_TOOL.name],
        stop: () => {
            logger.debug(`[agentBridgeMCP] server:stop sessionId=${client.sessionId}`);
            server.close();
        }
    }
}
