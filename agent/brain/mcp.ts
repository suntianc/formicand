import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { enabledMcpServers, piMcpServerConfig, readMcpFile } from "../../src/kit/mcp/mcp-config.js";
import { fillMcpSecrets } from "../../src/kit/mcp/mcp-secrets.js";
import { mcpFile, parseMcpSecrets } from "./installed.js";

/**
 * Register the MCP servers the owner approved, with their secrets filled in
 * here so the configuration Pi connects with is the only place they appear.
 * Registered while the extension loads, they connect when the session starts.
 * Returns what could not be registered; the brain runs without those servers.
 */
export async function registerBrainMcp(
  pi: ExtensionAPI,
  home: string,
  secretsText: string
): Promise<string[]> {
  const problems: string[] = [];
  const records = await readMcpFile(mcpFile(home));
  for (const record of records) if (record.error) problems.push(`${record.name}: ${record.error}`);
  const secrets = parseMcpSecrets(secretsText);
  for (const { name, config } of enabledMcpServers(records)) {
    try {
      pi.registerMcpServer(
        name,
        piMcpServerConfig(fillMcpSecrets(config, secrets[name] ?? {})) as Parameters<
          ExtensionAPI["registerMcpServer"]
        >[1]
      );
    } catch (error) {
      problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
}
