import { join } from "node:path";
import { readFileSync } from "node:fs";
import { atomicWrite } from "../storage/atomic-file.js";
import { mcpFileText, parseMcpFile, readMcpFile, type McpServerRecord } from "../kit/mcp/mcp-config.js";

/** The one MCP configuration, `~/.formicand/mcp.json`, shared by every project. */
export function mcpConfigPath(home: string): string {
  return join(home, "mcp.json");
}

export async function readMcpServers(home: string): Promise<McpServerRecord[]> {
  return readMcpFile(mcpConfigPath(home));
}

export function readMcpServersSync(home: string): McpServerRecord[] {
  const path = mcpConfigPath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return parseMcpFile(text, path);
}

/** The file may hold tokens in `env` and `headers`, so only the owner can read it. */
export async function writeMcpServers(home: string, servers: Array<{ name: string; config: unknown }>) {
  await atomicWrite(mcpConfigPath(home), mcpFileText(servers), { mode: 0o600 });
}
