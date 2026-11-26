/**
 * AgentBridge MCP STDIO bridge
 *
 * Minimal STDIO MCP server exposing a single tool `change_title`.
 * On invocation it forwards the tool call to the session's AgentBridge HTTP MCP server
 * using the StreamableHTTPClientTransport.
 *
 * Configure the target HTTP MCP URL via env var `AGENT_BRIDGE_MCP_URL` or
 * via CLI flag `--url <http://127.0.0.1:PORT>`.
 *
 * Note: This process must not print to stdout as it would break MCP STDIO.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { LIST_ARTIFACTS_TOOL, PUBLISH_ARTIFACT_TOOL, READ_ARTIFACT_TOOL } from '@/claude/utils/artifactTool';
import { LIST_SESSIONS_TOOL, MESSAGE_SESSION_TOOL, START_SUB_SESSION_TOOL, SUB_SESSION_AGENTS_TOOL } from '@/claude/utils/sessionTools';
import { MEMORY_READ_TOOL, MEMORY_WRITE_TOOL } from '@/claude/utils/memoryTools';

function parseArgs(argv: string[]): { url: string | null } {
  let url: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && i + 1 < argv.length) {
      url = argv[i + 1];
      i++;
    }
  }
  return { url };
}

async function main() {
  // Resolve target HTTP MCP URL
  const { url: urlFromArgs } = parseArgs(process.argv.slice(2));
  const baseUrl = urlFromArgs || process.env.AGENT_BRIDGE_MCP_URL || '';

  if (!baseUrl) {
    // Write to stderr; never stdout.
    process.stderr.write(
      '[agent-bridge-mcp] Missing target URL. Set AGENT_BRIDGE_MCP_URL or pass --url <http://127.0.0.1:PORT>\n'
    );
    process.exit(2);
  }

  let httpClient: Client | null = null;

  async function ensureHttpClient(): Promise<Client> {
    if (httpClient) return httpClient;
    const client = new Client(
      { name: 'agent-bridge-mcp', version: '1.0.0' },
      { capabilities: {} }
    );

    const transport = new StreamableHTTPClientTransport(new URL(baseUrl));
    await client.connect(transport);
    httpClient = client;
    return client;
  }

  // Create STDIO MCP server
  const server = new McpServer({
    name: 'AgentBridge',
    version: '1.0.0',
  });

  // Register the single tool and forward to HTTP MCP
  server.registerTool(
    'change_title',
    {
      description: 'Change the title of the current chat session',
      title: 'Change Chat Title',
      inputSchema: {
        title: z.string().describe('The new title for the chat session'),
      },
    },
    async (args) => {
      try {
        const client = await ensureHttpClient();
        const response = await client.callTool({ name: 'change_title', arguments: args });
        // Pass-through response from HTTP server
        return response as any;
      } catch (error) {
        return {
          content: [
            { type: 'text', text: `Failed to change chat title: ${error instanceof Error ? error.message : String(error)}` },
          ],
          isError: true,
        };
      }
    }
  );

  // publish_artifact: same tool as the in-process server, forwarded as is.
  server.registerTool(
    PUBLISH_ARTIFACT_TOOL.name,
    {
      description: PUBLISH_ARTIFACT_TOOL.description,
      title: PUBLISH_ARTIFACT_TOOL.title,
      inputSchema: PUBLISH_ARTIFACT_TOOL.inputSchema,
    },
    async (args) => {
      try {
        const client = await ensureHttpClient();
        return (await client.callTool({ name: PUBLISH_ARTIFACT_TOOL.name, arguments: args })) as any;
      } catch (error) {
        return {
          content: [{ type: 'text', text: `Failed to publish: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );

  // list_artifacts and read_artifact: forwarded like publish_artifact.
  for (const tool of [LIST_ARTIFACTS_TOOL, READ_ARTIFACT_TOOL]) {
    server.registerTool(
      tool.name,
      { description: tool.description, title: tool.title, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        try {
          const client = await ensureHttpClient();
          return (await client.callTool({ name: tool.name, arguments: args })) as any;
        } catch (error) {
          return {
            content: [{ type: 'text', text: `Failed to read: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );
  }

  // list_sessions and message_session: forwarded like the artifact tools, so Codex and ACP agents
  // can answer the sessions that message them (only Claude could, 11-23).
  for (const tool of [LIST_SESSIONS_TOOL, MESSAGE_SESSION_TOOL, START_SUB_SESSION_TOOL, SUB_SESSION_AGENTS_TOOL]) {
    server.registerTool(
      tool.name,
      { description: tool.description, title: tool.title, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        try {
          const client = await ensureHttpClient();
          return (await client.callTool({ name: tool.name, arguments: args })) as any;
        } catch (error) {
          return {
            content: [{ type: 'text', text: `Not sent: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );
  }

  // memory_read and memory_write: the project's memory, for every agent (Claude Code also has its own way).
  for (const tool of [MEMORY_READ_TOOL, MEMORY_WRITE_TOOL]) {
    server.registerTool(
      tool.name,
      { description: tool.description, title: tool.title, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        try {
          const client = await ensureHttpClient();
          return (await client.callTool({ name: tool.name, arguments: args })) as any;
        } catch (error) {
          return {
            content: [{ type: 'text', text: `The memory did not answer: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );
  }

  // Start STDIO transport
  const stdio = new StdioServerTransport();
  await server.connect(stdio);
}

// Start and surface fatal errors to stderr only
main().catch((err) => {
  try {
    process.stderr.write(`[agent-bridge-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  } finally {
    process.exit(1);
  }
});

