#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ApiClient } from './auth/api-client.js';
import { loadCredentials, CredentialError } from './auth/token-loader.js';
import { SessionState } from './context/session-state.js';
import { loadWorkspaceConfig } from './context/workspace-config.js';
import { buildServer } from './server.js';
import { CLI_SUBCOMMANDS, runCli } from './cli.js';

// Single-bin entrypoint. Two modes:
//   1. No args (or unrecognized first arg) → run as stdio MCP server.
//      Spawned by Claude Code via `npx -y @konsulto/mcp` from
//      ~/.claude/mcp.json. NEVER use console.log here — stdout is the
//      MCP transport. Diagnostics go to stderr.
//   2. First arg in CLI_SUBCOMMANDS (init / whoami / doctor / help) →
//      delegate to runCli(). stdout is the user's terminal in this mode.
//
// Single bin (`mcp`) by design: npm 10's npx no longer auto-resolves a
// matching-unscoped-name bin when multiple bins are declared, so
// `npx @konsulto/mcp` errors with "could not determine executable to run"
// the moment we have more than one bin entry. Subcommand dispatch keeps
// the user-facing UX simple while collapsing to a single bin.

async function main(): Promise<void> {
  const subcommand = process.argv[2];
  if (subcommand && CLI_SUBCOMMANDS.has(subcommand)) {
    await runCli();
    return;
  }

  let creds;
  try {
    creds = loadCredentials();
  } catch (err) {
    const msg = err instanceof CredentialError
      ? err.message
      : err instanceof Error
        ? err.message
        : String(err);
    process.stderr.write(`[konsulto-mcp] startup failed: ${msg}\n`);
    process.exit(1);
  }

  // .konsulto.yml only pins an audit. It is discovered by walking up the
  // folder tree, so it must never decide where the token is sent.
  const workspace = loadWorkspaceConfig();
  if (workspace?.ignoredEndpoint) {
    process.stderr.write(
      `[konsulto-mcp] ignoring "endpoint" in ${workspace.configPath} — the API ` +
        'endpoint is taken only from your credentials file or KONSULTO_ENDPOINT.\n',
    );
  }

  const client = new ApiClient(creds);
  const state = new SessionState();

  // Pre-pin active audit if .konsulto.yml carries one. Failure to resolve
  // (audit deleted, user lost access) is non-fatal — the user can still
  // use konsulto_set_active_audit to switch.
  if (workspace?.audit) {
    try {
      // We accept an ID directly OR a slug. Resolution happens against the
      // /audits endpoint with a fast-path for ObjectId.
      if (/^[a-f0-9]{24}$/i.test(workspace.audit)) {
        const audit = (await client.get<any>(`/audits/${workspace.audit}`)) as any;
        if (audit) {
          state.setActiveAudit({
            id: String(audit._id ?? audit.id),
            name: audit.name,
          });
        }
      } else {
        // Treat as a name to fuzzy-resolve against the user's audits.
        const data = (await client.get<any>('/audits', {
          params: { page: '1', limit: '100', memberOnly: 'true' },
        })) as any;
        const items = (data?.items ?? data?.data ?? data ?? []) as any[];
        const norm = workspace.audit.toLowerCase().trim();
        const found =
          items.find((a) => String(a.name).toLowerCase() === norm) ??
          (items.filter((a) => String(a.name).toLowerCase().includes(norm)).length === 1
            ? items.find((a) => String(a.name).toLowerCase().includes(norm))
            : null);
        if (found) {
          state.setActiveAudit({ id: String(found._id ?? found.id), name: found.name });
        } else {
          process.stderr.write(
            `[konsulto-mcp] .konsulto.yml at ${workspace.configPath} pins "${workspace.audit}" but no matching audit was found. ` +
              `Use konsulto_set_active_audit to switch manually.\n`,
          );
        }
      }
    } catch (err) {
      process.stderr.write(
        `[konsulto-mcp] could not resolve audit pin from ${workspace.configPath}: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
    }
  }

  const server = buildServer({ client, state, workspace });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Stay alive until the transport closes (Claude Code disconnect or stdin EOF).
}

main().catch((err) => {
  process.stderr.write(
    `[konsulto-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
