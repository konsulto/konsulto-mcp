import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { toMarkdown } from 'tiptap-converter';
import { withReadableImages } from './render/body-images.js';
import { ApiClient } from './auth/api-client.js';
import { SessionState } from './context/session-state.js';
import { loadWorkspaceConfig, WorkspaceConfig } from './context/workspace-config.js';
import { ToolError } from './errors/agent-actionable.js';
import {
  captureClipboardImage,
  captureLatestScreenshot,
  formatAge,
  makeImagePreview,
} from './capture/local-capture.js';

// Canonical section keys + common aliases. Pentesters say "recommendations"
// or "mitigation" naturally; the LLM should be able to pass them through
// without having to know the canonical name. Anything not in this map
// falls through to the backend, which 400s with a clear list of valid
// sections — so unknown inputs get a useful error rather than a silent
// rejection at the zod schema layer.
const SECTION_ALIASES: Record<string, string> = {
  description: 'description',
  summary: 'description',
  details: 'description',
  poc: 'poc',
  'proof of concept': 'poc',
  'steps to reproduce': 'poc',
  steps: 'poc',
  impact: 'impact',
  'business impact': 'impact',
  remediation: 'remediation',
  remediations: 'remediation',
  recommendation: 'remediation',
  recommendations: 'remediation',
  mitigation: 'remediation',
  mitigations: 'remediation',
  solution: 'remediation',
  solutions: 'remediation',
  fix: 'remediation',
  fixes: 'remediation',
  references: 'references',
  links: 'references',
  sources: 'references',
  // Hebrew headings (mirrors the backend alias map) so section tools work on
  // Hebrew findings too.
  תיאור: 'description',
  פרטים: 'description',
  'הוכחת היתכנות': 'poc',
  'שלבים לשחזור': 'poc',
  השפעה: 'impact',
  'המלצות לתיקון': 'remediation',
  המלצה: 'remediation',
  המלצות: 'remediation',
  תיקון: 'remediation',
  הפניות: 'references',
  מקורות: 'references',
};

// How to put an image where it belongs — shared by the write tools.
const IMAGE_ANCHOR_HELP =
  'IMAGES: upload each one with konsulto_attach_evidence, then place it on its ' +
  'own line exactly where it belongs: ![caption](evidence:<evidenceId>). Write ' +
  'a PoC as a story — step text, its screenshot, next step, code blocks in ' +
  'between. External image URLs are dropped.';

function normalizeSection(input: string): string {
  const norm = input.toLowerCase().trim();
  // Canonical aliases win; otherwise return the normalized (lowercased) form so
  // custom layout-section keys match the backend's normalized heading text.
  return SECTION_ALIASES[norm] ?? norm;
}

// Single source of truth for the version clients see in `initialize` — read
// from package.json so a release bump can't leave this stale again.
const PACKAGE_VERSION: string = createRequire(import.meta.url)('../package.json').version;

const SECTION_DESCRIPTION =
  'Section name. Canonical: description, poc, impact, remediation, references. ' +
  'Aliases accepted: summary, recommendations, mitigation, fix, steps to reproduce, etc.';

// Finding statuses are tenant-customizable (rename/reorder/archive/add). The
// agent must use a real status KEY from this tenant's catalog — call
// konsulto_list_finding_statuses to discover them. Built-ins shown as examples;
// they are NOT exhaustive. The backend validates and returns an actionable
// error for an unknown key, so we keep this a free-form string (the same
// discovery-tool pattern as konsulto_get_finding_format).
// A finding's asset reference — the exact shape the backend validates.
// `z.any()` here let mis-shaped refs through to compose, where Mongoose
// stored them as bare `{ _id }` entries that broke later saves.
const ASSET_REF_SCHEMA = z
  .object({
    type: z.string().describe('Asset type, as returned by konsulto_list_assets'),
    ref: z
      .string()
      .describe('The asset `id` returned by konsulto_list_assets — put it in `ref`, not `id`/`_id`'),
    endpoint: z.string().optional().describe('URL / hostname / IP shown for the asset'),
  })
  .describe('Asset reference { type, ref, endpoint? }');

const STATUS_KEY_DESCRIPTION =
  'Tenant status KEY. Tenants customize statuses — call ' +
  'konsulto_list_finding_statuses for valid keys. Built-in examples: ' +
  'open, accepted, mitigated, closed, rejected.';

// Build and configure the MCP server. Tools register here. The transport
// (stdio) is bound in index.ts so this module can be imported and
// inspected by the helper CLI without spawning a server.

export function buildServer(opts: {
  client: ApiClient;
  state: SessionState;
  workspace: WorkspaceConfig | null;
}): McpServer {
  const { client, state, workspace } = opts;

  const server = new McpServer({
    name: 'konsulto',
    version: PACKAGE_VERSION,
  });

  // ---------------------------------------------------------------------------
  // Identity / context
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_whoami',
    'Show who the MCP is acting as, their permissions, the active audit, and ' +
      'how authentication is configured. Call this first in any session to ' +
      'orient yourself before performing actions. Returns user identity, ' +
      'tenant, role permissions, MCP token expiry, and active audit pin.',
    {},
    async () => {
      try {
        const profile = (await client.get<any>('/users/profile')) as any;
        const active = state.getActiveAudit();
        return ok({
          user: {
            id: profile?._id ?? profile?.userId,
            username: profile?.username,
            email: profile?.email,
            name: [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || profile?.username,
          },
          tenant: {
            features: profile?.tenantFeatures ?? {},
          },
          permissions: profile?.resolvedPermissions ?? [],
          activeAudit: active,
          workspaceConfig: workspace
            ? { configPath: workspace.configPath, pinnedAudit: workspace.audit }
            : null,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Audits
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_list_my_audits',
    'List audits to find the audit ID you want to work in. By default (scope ' +
      '"mine") returns only audits you are attached to — creator, lead, ' +
      'reviewer, or contributor. Pass scope "all" to list every audit in the ' +
      'tenant you can read. Filter by status (active/draft/completed/archived).',
    {
      scope: z
        .enum(['mine', 'all'])
        .default('mine')
        .describe(
          '"mine" (default) = audits you are creator/lead/reviewer/contributor ' +
            'of. "all" = every audit in the tenant you have read access to.',
        ),
      status: z
        .enum(['active', 'draft', 'completed', 'archived'])
        .optional()
        .describe('Filter to a single status. Omit to return all.'),
      limit: z.number().int().min(1).max(100).default(25).optional(),
    },
    async ({ scope, status, limit }) => {
      try {
        // scope "mine" → memberOnly=true: backend restricts to audits where the
        // caller is creator, lead auditor, or a team member (any role). scope
        // "all" omits memberOnly, so the backend returns every tenant audit the
        // caller can read (gated server-side by the audits:read permission).
        const params: Record<string, string> = {
          page: '1',
          limit: String(limit ?? 25),
        };
        if ((scope ?? 'mine') === 'mine') params.memberOnly = 'true';
        if (status) params.status = status;
        const data = (await client.get<any>('/audits', { params })) as any;
        const items = data?.items ?? data?.data ?? data ?? [];
        return ok({
          audits: items.map((a: any) => ({
            id: String(a._id ?? a.id),
            name: a.name,
            status: a.status,
            startDate: a.startDate,
            endDate: a.endDate,
            webUrl: client.webUrl(`/audits/${a._id ?? a.id}`),
          })),
          activeAudit: state.getActiveAudit(),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_set_active_audit',
    'Pin one audit as the session\'s active audit. Subsequent tools that ' +
      'take an optional audit argument will default to this one. Accepts an ' +
      'audit ID OR a substring of the audit name (fuzzy match — exact match ' +
      'wins, then unique substring). Folder-level pinning via .konsulto.yml ' +
      'is the recommended persistent alternative.',
    {
      audit: z.string().min(1).describe('Audit ID or name substring.'),
    },
    async ({ audit }) => {
      try {
        // Try direct ID first.
        if (/^[a-f0-9]{24}$/i.test(audit)) {
          const got = (await client.get<any>(`/audits/${audit}`)) as any;
          if (got) {
            state.setActiveAudit({ id: String(got._id ?? got.id), name: got.name });
            return ok({
              activeAudit: state.getActiveAudit(),
              webUrl: client.webUrl(`/audits/${got._id ?? got.id}`),
            });
          }
        }
        // Fuzzy by name. memberOnly=true so a misspelled name in a busy
        // tenant doesn't match an audit the user isn't on.
        const data = (await client.get<any>('/audits', {
          params: { page: '1', limit: '100', memberOnly: 'true' },
        })) as any;
        const items = (data?.items ?? data?.data ?? data ?? []) as any[];
        const norm = audit.toLowerCase().trim();
        const exact = items.find((a) => String(a.name).toLowerCase() === norm);
        const partial = items.filter((a) =>
          String(a.name).toLowerCase().includes(norm),
        );
        const chosen = exact ?? (partial.length === 1 ? partial[0] : null);
        if (!chosen) {
          if (partial.length === 0) {
            throw new ToolError(
              `No audit found matching "${audit}". Run konsulto_list_my_audits to see what's available.`,
            );
          }
          throw new ToolError(
            `Multiple audits match "${audit}": ${partial
              .map((a) => a.name)
              .join(', ')}. Use a more specific name or pass the audit ID.`,
          );
        }
        state.setActiveAudit({ id: String(chosen._id ?? chosen.id), name: chosen.name });
        return ok({
          activeAudit: state.getActiveAudit(),
          webUrl: client.webUrl(`/audits/${chosen._id ?? chosen.id}`),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_get_audit_context',
    'One-shot orientation tool — returns the active audit\'s name, status, ' +
      'dates, scope element count, asset count, finding severity rollup, and ' +
      'team. Call this at session start (after whoami) to ground yourself ' +
      'before doing work in the audit. Defaults to the active audit; pass ' +
      'audit to override.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
    },
    async ({ audit }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const a = (await client.get<any>(`/audits/${auditId}`)) as any;
        return ok({
          audit: {
            id: String(a._id ?? a.id),
            name: a.name,
            status: a.status,
            startDate: a.startDate,
            endDate: a.endDate,
            description: a.description,
            severitySummary: a.severitySummary ?? null,
            maxSeverityOpen: a.maxSeverityOpen ?? null,
            scopeCount: Array.isArray(a.scopes) ? a.scopes.length : 0,
            assetCount: Array.isArray(a.assets) ? a.assets.length : 0,
            teamMembers: Array.isArray(a.teamMembers) ? a.teamMembers : [],
            tags: a.tags ?? [],
          },
          webUrl: client.webUrl(`/audits/${a._id ?? a.id}`),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_audit_summary',
    'Aggregate finding counts for an audit: total, breakdown by severity ' +
      '(critical/high/medium/low/informative), breakdown by status ' +
      '(by the tenant\'s status keys — open/accepted/mitigated/closed/rejected ' +
      'are the built-ins, but tenants customize these), recent activity (last 7d ' +
      'and 30d), and last-finding timestamp. Use this for "what is the ' +
      'state of this audit" orientation before search_findings or compose. ' +
      'Prefer over get_audit_context when you want live counts rather than ' +
      'audit metadata. Defaults to the active audit.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
    },
    async ({ audit }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const summary = (await client.get<any>(`/audits/${auditId}/summary`)) as any;
        return ok({
          ...summary,
          webUrl: client.webUrl(`/audits/${auditId}`),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Templates (search-only — descriptions live on the server)
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_search_templates',
    'Search the finding-template catalog. Returns a slim shape (id, title, ' +
      'severity, summary, slot names, taxonomy) — NOT the full template body. ' +
      'Use this to pick a template before calling konsulto_compose_finding. ' +
      'When multiple candidates match, prefer the one whose summary best fits ' +
      'the evidence in hand.',
    {
      q: z.string().optional().describe('Free-text search across title and aliases.'),
      severity: z
        .enum(['critical', 'high', 'medium', 'low', 'informative'])
        .optional(),
      limit: z.number().int().min(1).max(50).default(10).optional(),
    },
    async ({ q, severity, limit }) => {
      try {
        const params: Record<string, string> = {
          slim: '1',
          page: '1',
          limit: String(limit ?? 10),
        };
        if (q) params.search = q;
        if (severity) params.severity = severity;
        const data = (await client.get<any>('/finding-templates', { params })) as any;
        const items = data?.items ?? data?.data ?? data ?? [];
        return ok({ templates: items });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Findings — search, compose, update, bulk status
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_search_findings',
    'Search findings within an audit. Defaults to the active audit when set. ' +
      'Returns titles, severities, statuses, and IDs — the body field is not ' +
      'included. Use to check for duplicates before creating a new finding ' +
      'and to find a specific finding to update or attach evidence to.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
      q: z.string().optional().describe('Search across finding title.'),
      severity: z
        .enum(['critical', 'high', 'medium', 'low', 'informative'])
        .optional(),
      status: z
        .string()
        .optional()
        .describe(`Filter by status. ${STATUS_KEY_DESCRIPTION}`),
      limit: z.number().int().min(1).max(100).default(25).optional(),
    },
    async ({ audit, q, severity, status, limit }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const params: Record<string, string> = {
          auditId,
          page: '1',
          limit: String(limit ?? 25),
        };
        if (q) params.search = q;
        if (severity) params.severity = severity;
        if (status) params.status = status;
        const data = (await client.get<any>('/findings', { params })) as any;
        const items = (data?.items ?? data?.data ?? data ?? []) as any[];
        return ok({
          findings: items.map((f) => ({
            id: String(f._id ?? f.id),
            title: f.title,
            severity: f.severity,
            status: f.status,
            createdAt: f.createdAt,
            webUrl: client.webUrl(`/audits/${auditId}/findings/${f._id ?? f.id}`),
          })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_get_finding',
    'Read a single finding by ID, including its body rendered as markdown ' +
      'so the LLM can reason about the prose. Use when the user asks to ' +
      'review, explain, or summarize a specific finding. The body markdown ' +
      'is alongside the structured fields (severity, status, taxonomy, etc.).',
    {
      findingId: z.string(),
    },
    async ({ findingId }) => {
      try {
        const finding = (await client.get<any>(`/findings/${findingId}`)) as any;
        const bodyMarkdown = renderBodyMarkdownSafe(finding?.body?.blocks);
        return ok({
          finding: {
            id: String(finding._id ?? finding.id),
            title: finding.title,
            severity: finding.severity,
            status: finding.status,
            taxonomy: finding.taxonomy ?? {},
            assets: finding.assets ?? [],
            evidenceCount: Array.isArray(finding.evidenceBundleIds)
              ? finding.evidenceBundleIds.length
              : 0,
            createdAt: finding.createdAt,
            updatedAt: finding.updatedAt,
          },
          bodyMarkdown,
          webUrl: client.webUrl(
            `/audits/${finding.auditId}/findings/${finding._id ?? finding.id}`,
          ),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_read_section',
    'Read just one section of a finding\'s body as markdown. Use for ' +
      '"explain the POC", "summarize the impact", "show me the remediation". ' +
      'Cheaper context-wise than konsulto_get_finding when the user only ' +
      'cares about one section. Section name accepts aliases (recommendations, ' +
      'mitigation, summary, etc.) — they map to canonical names server-side.',
    {
      findingId: z.string(),
      section: z.string().describe(SECTION_DESCRIPTION),
    },
    async ({ findingId, section }) => {
      try {
        const canonical = normalizeSection(section);
        const finding = (await client.get<any>(`/findings/${findingId}`)) as any;
        const body = finding?.body?.blocks;
        if (!body || !Array.isArray(body.content)) {
          throw new ToolError(
            `Finding ${findingId} has no body content to read.`,
          );
        }
        const sectionMarkdown = extractSectionMarkdown(body, canonical);
        if (sectionMarkdown === null) {
          throw new ToolError(
            `No "${canonical}" section found in this finding. ` +
              `Use konsulto_get_finding to see the full body and which sections it has.`,
          );
        }
        return ok({
          findingId,
          section: canonical,
          markdown: sectionMarkdown,
          webUrl: client.webUrl(
            `/audits/${finding.auditId}/findings/${finding._id ?? finding.id}`,
          ),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_compose_finding',
    'Create a brand-new finding with a fully-formatted body. Author each ' +
      'section as Markdown in `sections` — the backend converts it to rich ' +
      'Tiptap (code blocks, tables, lists, links) so the finding looks like ' +
      'every other one on the audit. Call konsulto_get_finding_format FIRST to ' +
      'learn the exact sections + markdown rules for this audit. Do NOT pass ' +
      'Tiptap JSON, and do NOT repeat the section heading inside the markdown ' +
      '(the backend emits it). ' +
      IMAGE_ANCHOR_HELP +
      ' If the template starter contains an image placeholder such as ' +
      '"[Insert screenshot of the 200 response]", replace that line with the ' +
      'matching image anchor. The result reports where every image landed and ' +
      'which placeholders are still unfilled — relay those to the user.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
      templateId: z
        .string()
        .optional()
        .describe('Template to instantiate. Carries default severity, taxonomy.'),
      severity: z
        .enum(['critical', 'high', 'medium', 'low', 'informative'])
        .optional(),
      likelihood: z
        .enum(['low', 'medium', 'high'])
        .optional()
        .describe(
          'How likely exploitation is. Shown beside the severity in the editor ' +
            'and on the report. Pass it together with impactLevel on every ' +
            'finding, consistent with the severity; if omitted, the template ' +
            'defaults apply when the template severity is kept, else it stays empty.',
        ),
      impactLevel: z
        .enum(['low', 'medium', 'high'])
        .optional()
        .describe('Impact if exploited. Pass together with likelihood.'),
      title: z.string().optional().describe('Finding title.'),
      language: z
        .string()
        .optional()
        .describe(
          'Language of the section headings ("he", "en"). Pass the same value ' +
            'you gave konsulto_get_finding_format. When omitted: the audit\'s ' +
            'content language, else the language the finding is written in.',
        ),
      sections: z
        .record(z.string())
        .optional()
        .describe(
          'Per-section GFM Markdown. Keys: description, poc, impact, ' +
            'remediation, references (aliases like "recommendation" accepted), ' +
            'plus any custom section from get_finding_format. Each value is ' +
            'markdown WITHOUT its own heading. This is the preferred input. ' +
            'Place images inline with ![caption](evidence:<evidenceId>).',
        ),
      fields: z
        .object({
          title: z.string().optional(),
          summary: z.string().optional(),
          stepsToReproduce: z.array(z.string()).optional(),
          impact: z.string().optional(),
          remediation: z.string().optional(),
          references: z.array(z.any()).optional(),
        })
        .passthrough()
        .optional()
        .describe('DEPRECATED legacy flat prose. Prefer `sections` markdown.'),
      evidence: z
        .array(
          z.object({
            evidenceId: z.string(),
            caption: z.string().optional(),
            section: z
              .enum(['auto', 'description', 'poc', 'impact', 'remediation', 'references'])
              .optional(),
            placeholder: z
              .string()
              .optional()
              .describe(
                'Text of the template image placeholder this image replaces, ' +
                  'e.g. "200 response" for "[Insert screenshot of the 200 response]".',
              ),
          }),
        )
        .optional()
        .describe(
          'LEGACY placement — appends each image to the END of a section (or ' +
            'fills a placeholder). Prefer inline ![caption](evidence:<id>) ' +
            'anchors in `sections` for exact positioning.',
        ),
      assets: z
        .array(ASSET_REF_SCHEMA)
        .optional()
        .describe(
          'Affected assets as { type, ref, endpoint? }. Simpler: omit and call ' +
            'konsulto_link_asset after the finding is created.',
        ),
    },
    async ({
      audit,
      templateId,
      severity,
      likelihood,
      impactLevel,
      title,
      language,
      sections,
      fields,
      evidence,
      assets,
    }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        // Normalize section keys (recommendation → remediation, etc.) so the
        // LLM can use natural-language section names. Mirrors the backend's
        // alias map; unknown keys fall through for custom layout sections.
        const normSections = sections
          ? Object.fromEntries(
              Object.entries(sections).map(([k, v]) => [normalizeSection(k), v]),
            )
          : undefined;
        const mergedFields: Record<string, any> = { ...(fields ?? {}) };
        if (title) mergedFields.title = title;
        const body = {
          auditId,
          templateId,
          severity,
          likelihood,
          impactLevel,
          language,
          sections: normSections,
          fields: mergedFields,
          evidence: evidence ?? [],
          assets: assets ?? [],
        };
        const created = (await client.post<any>('/findings/compose', body)) as any;
        return ok({
          finding: {
            id: String(created._id ?? created.id),
            title: created.title,
            severity: created.severity,
            status: created.status,
          },
          ...composeOutcome(created.compose),
          webUrl: client.webUrl(`/audits/${auditId}/findings/${created._id ?? created.id}`),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_get_finding_format',
    'Return the section structure + markdown authoring rules for composing a ' +
      'finding in this audit. Call this BEFORE konsulto_compose_finding so the ' +
      'body you author is fully formatted (code blocks, tables, lists, links) ' +
      'and matches every other finding. Pass templateId to get that ' +
      "template's sections plus a markdown starter to adapt.",
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
      templateId: z
        .string()
        .optional()
        .describe('Template whose sections + markdown starter to return.'),
      layoutId: z
        .string()
        .regex(/^[0-9a-fA-F]{24}$/, 'layoutId must be a 24-character hex layout ID (not a language code — use `language`).')
        .optional()
        .describe(
          'Explicit finding-layout ID (24-char hex) to override the audit\'s ' +
            'layout. Rarely needed. NOT a language — use `language` for that.',
        ),
      language: z
        .string()
        .optional()
        .describe(
          'Language code to author in (e.g. "he", "en"). Defaults to the ' +
            "audit's report language; the response lists `availableLanguages`.",
        ),
    },
    async ({ audit, templateId, layoutId, language }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const params: Record<string, string> = { auditId };
        if (templateId) params.templateId = templateId;
        if (layoutId) params.layoutId = layoutId;
        if (language) params.language = language;
        const data = (await client.get<any>('/findings/compose-format', {
          params,
        })) as any;
        return ok(data);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_list_finding_statuses',
    'List this tenant\'s finding statuses. Statuses are tenant-customizable ' +
      '(renamed/added/archived), so call this BEFORE setting or filtering a ' +
      'finding status to learn the valid keys. Use the `key`; `semantic` tells ' +
      'you what it means (active/accepted/mitigated/resolved/dismissed) so you ' +
      'can pick the right one regardless of the tenant\'s label.',
    {},
    async () => {
      try {
        const data = (await client.get<any>('/finding-statuses')) as any;
        const items = (data?.data ?? data ?? []) as any[];
        const statuses = items
          // Archived statuses can't be assigned — omit from the assignable list.
          .filter((s) => !s.archived)
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
          .map((s) => ({
            key: s.key,
            label: s.labelI18n?.en ?? Object.values(s.labelI18n ?? {})[0] ?? s.key,
            semantic: s.semantic,
            isDefault: !!s.isDefault,
            system: !!s.system,
          }));
        return ok({ statuses });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_update_finding',
    'Update scalar fields on an existing finding. Use this for changing ' +
      'title, severity, likelihood, impactLevel, status, taxonomy, or assets — NOT for editing the ' +
      'prose body (use konsulto_append_to_section / konsulto_replace_section ' +
      'for that). NOT for evidence (use konsulto_add_evidence_to_finding).',
    {
      findingId: z.string(),
      patch: z
        .object({
          title: z.string().optional(),
          severity: z
            .enum(['critical', 'high', 'medium', 'low', 'informative'])
            .optional(),
          likelihood: z.enum(['low', 'medium', 'high']).optional(),
          impactLevel: z.enum(['low', 'medium', 'high']).optional(),
          status: z.string().optional().describe(STATUS_KEY_DESCRIPTION),
          taxonomy: z.any().optional(),
          assets: z.array(ASSET_REF_SCHEMA).optional(),
        })
        .passthrough(),
    },
    async ({ findingId, patch }) => {
      try {
        const updated = (await client.put<any>(`/findings/${findingId}`, patch)) as any;
        return ok({
          finding: {
            id: String(updated._id ?? updated.id),
            title: updated.title,
            severity: updated.severity,
            status: updated.status,
          },
          webUrl: client.webUrl(
            `/audits/${updated.auditId}/findings/${updated._id ?? updated.id}`,
          ),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_delete_finding',
    'Delete ONE finding (moves it to Trash — restorable from the Konsulto web ' +
      'app until the retention period ends). Use only when the user ' +
      'explicitly asks to delete or remove a specific finding, e.g. a ' +
      'duplicate or one created by mistake. Never delete to "replace" a ' +
      'finding — edit it instead. TWO STEPS: call first WITHOUT confirm to ' +
      'get a preview, show it to the user, and only after they agree call ' +
      'again with confirm: true. One finding per call, by ID only.',
    {
      findingId: z
        .string()
        .regex(/^[0-9a-fA-F]{24}$/, 'findingId must be a 24-character hex finding ID.')
        .describe('ID of the finding to delete (from konsulto_search_findings).'),
      confirm: z
        .boolean()
        .optional()
        .describe(
          'Leave unset for the preview. Set true ONLY after the user has seen ' +
            'the preview and confirmed this exact finding.',
        ),
    },
    async ({ findingId, confirm }) => {
      try {
        // Always re-read: the preview is what the user approves, and the
        // confirm call must act on a finding that still exists.
        const finding = (await client.get<any>(`/findings/${findingId}`)) as any;
        const id = String(finding._id ?? finding.id);
        const published = String(finding.publishedToPortal?.state ?? '').startsWith('published');
        const summary = {
          id,
          title: finding.title,
          severity: finding.severity,
          status: finding.status,
          images: Array.isArray(finding.evidenceBundleIds) ? finding.evidenceBundleIds.length : 0,
          linkedAssets: Array.isArray(finding.assets) ? finding.assets.length : 0,
          sharedToClientPortal: published,
          webUrl: client.webUrl(`/audits/${finding.auditId}/findings/${id}`),
        };
        if (confirm !== true) {
          return ok({
            preview: true,
            deleted: false,
            finding: summary,
            effects: [
              'Moves the finding to Trash (restorable from the web app).',
              'Removes it from the audit\'s severity counts and marks reports built from this audit as out of date.',
              ...(published ? ['Unpublishes it from the client portal.'] : []),
            ],
            message:
              'NOTHING was deleted. Show this finding to the user and ask them to ' +
              'confirm. Then call again with confirm: true.',
          });
        }
        const removed = (await client.delete<any>(`/findings/${id}`)) as any;
        // The API returns how many findings it moved to Trash; 0 means it was
        // already deleted (or a concurrent delete won the race).
        const count = typeof removed === 'number' ? removed : Number(removed?.data ?? removed?.count ?? 1);
        if (count === 0) {
          throw new ToolError(`Finding ${id} was not deleted — it is already in Trash.`);
        }
        return ok({
          deleted: true,
          finding: { id, title: summary.title, severity: summary.severity },
          message:
            'Moved to Trash. It can be restored from Trash in the Konsulto web app ' +
            'until the retention period ends.',
          auditUrl: client.webUrl(`/audits/${finding.auditId}`),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_bulk_update_status',
    'Change the status of many findings at once. Use for "client confirmed ' +
      'the fix on all of these" or "all stale findings should be closed". ' +
      'Set dryRun: true first to preview affected findings before committing.',
    {
      findingIds: z.array(z.string()).min(1),
      status: z.string().describe(STATUS_KEY_DESCRIPTION),
      dryRun: z.boolean().optional().default(false),
    },
    async ({ findingIds, status, dryRun }) => {
      try {
        if (dryRun) {
          // Pre-fetch the targets so the agent can show the user what will
          // change before they confirm. Backend has no native dry-run on the
          // bulk endpoint; this simulates it client-side.
          const fetched = await Promise.all(
            findingIds.map((id) => client.get<any>(`/findings/${id}`).catch(() => null)),
          );
          return ok({
            dryRun: true,
            wouldUpdate: fetched
              .filter((f) => f)
              .map((f: any) => ({
                id: String(f._id ?? f.id),
                title: f.title,
                currentStatus: f.status,
                newStatus: status,
              })),
            message:
              'Re-call with dryRun: false to apply. Show this list to the user first.',
          });
        }
        const result = (await client.post<any>('/findings/bulk-update-status', {
          ids: findingIds,
          updates: { status },
        })) as any;
        return ok({ result, count: findingIds.length, newStatus: status });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Evidence — upload + graft
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_attach_evidence',
    'Upload a file (or inline content) as an attachment in the active audit. ' +
      'Returns an evidenceId. Pass the evidenceId to konsulto_add_evidence_to_finding ' +
      'or include it in konsulto_compose_finding\'s evidence array to graft it ' +
      'into a finding\'s body. This tool only uploads — it does NOT link to a ' +
      'finding by itself. Exactly one of filePath/content/contentBase64/source ' +
      'must be set. Images pasted into the chat never reach this server — for ' +
      'those, use source: "clipboard" (image is usually still on the clipboard) ' +
      'or source: "latest-screenshot", or have the user drag the image FILE ' +
      'into the chat and pass its path as filePath.',
    {
      audit: z.string().optional(),
      filePath: z
        .string()
        .optional()
        .describe('Local path to a file. The MCP reads it and uploads.'),
      content: z
        .string()
        .optional()
        .describe('Inline text content (e.g. nmap output, curl transcript).'),
      contentBase64: z
        .string()
        .optional()
        .describe('Inline binary as base64. Use for small images/files.'),
      source: z
        .enum(['clipboard', 'latest-screenshot'])
        .optional()
        .describe(
          'Grab the image locally instead of passing bytes: "clipboard" reads ' +
            'an image off the OS clipboard; "latest-screenshot" picks the ' +
            'newest image in the OS screenshots folder. macOS + Windows only. ' +
            'The result echoes the grabbed image — VERIFY with the user that ' +
            'it is the intended one before linking it to a finding.',
        ),
      filename: z
        .string()
        .optional()
        .describe('Suggested filename when using content/contentBase64. Defaults to evidence.txt / .bin.'),
      kind: z
        .enum(['transcript', 'command', 'screenshot', 'log', 'json', 'file'])
        .optional()
        .describe('Hint for how Konsulto should render this. Optional.'),
    },
    async ({ audit, filePath, content, contentBase64, source, filename, kind }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const provided = [filePath, content, contentBase64, source].filter(Boolean).length;
        if (provided !== 1) {
          throw new ToolError(
            'Exactly one of filePath, content, contentBase64, source must be set.',
          );
        }

        let bytes: Buffer;
        let resolvedName: string;
        let mimeType: string;
        let captured: Awaited<ReturnType<typeof captureClipboardImage>> | null = null;
        if (filePath) {
          bytes = await readFile(filePath);
          resolvedName = filename ?? basename(filePath);
          mimeType = guessMimeFromName(resolvedName);
        } else if (content !== undefined) {
          bytes = Buffer.from(content, 'utf8');
          resolvedName = filename ?? defaultFilenameForKind(kind, 'txt');
          mimeType = 'text/plain';
        } else if (source) {
          captured =
            source === 'clipboard'
              ? await captureClipboardImage()
              : await captureLatestScreenshot();
          bytes = captured.bytes;
          resolvedName = filename ?? captured.filename;
          mimeType = captured.mimeType;
        } else {
          bytes = Buffer.from(contentBase64!, 'base64');
          resolvedName = filename ?? defaultFilenameForKind(kind, 'bin');
          mimeType = guessMimeFromName(resolvedName);
        }

        // 1) Get presigned URL.
        // `purpose` is an API enum — must be 'evidence.attachment' or
        // 'editor.derived', NOT the `kind` render hint. This tool is the
        // user-facing "attach a file to a finding" flow, so it always creates
        // an evidence attachment. Hardcoded (not a tool param) on purpose:
        // editor.derived is for AI-editor artifacts, a flow the MCP doesn't
        // expose. `kind` stays a separate rendering hint (filename + echo).
        const presign = (await client.post<any>('/attachments/presign-upload', {
          filename: resolvedName,
          mimeType,
          size: bytes.byteLength,
          auditId,
          purpose: 'evidence.attachment',
        })) as any;

        // 2) PUT to S3
        if (!presign?.uploadUrl) {
          throw new ToolError('Backend did not return a presigned uploadUrl');
        }
        const { default: axios } = await import('axios');
        await axios.put(presign.uploadUrl, bytes, {
          headers: { 'Content-Type': mimeType, ...(presign.requiredHeaders ?? {}) },
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        });

        // 3) Register the upload — the backend's presign-upload endpoint
        // creates BOTH an Attachment (raw file metadata) and an
        // EvidenceItem (audit/tenant-scoped wrapper) and returns:
        //   { uploadUrl, requiredHeaders, key, bucket,
        //     attachment: <attachmentId>, evidenceItemId: <wrapperId> }
        //
        // We surface evidenceItemId as the canonical evidenceId because:
        //   - It's tenant- and audit-scoped (the attachment alone isn't).
        //   - It's what the backend's add-evidence-to-finding /
        //     compose-finding flows look up to validate ownership.
        //   - It's the right thing for activity-feed references.
        //
        // The legacy attachmentId/evidenceId/id fields stay as fallbacks
        // so older backends or alternative wirings don't break, but the
        // primary read is evidenceItemId.
        const evidenceId =
          presign.evidenceItemId ??
          presign.attachmentId ??
          presign.evidenceId ??
          presign.id ??
          null;
        if (!evidenceId) {
          throw new ToolError(
            'Upload succeeded but the backend did not return an evidence ID. ' +
              'Expected `evidenceItemId` in the presign-upload response.',
          );
        }

        const payload: Record<string, unknown> = {
          evidenceId,
          filename: resolvedName,
          size: bytes.byteLength,
          mimeType,
          kind: kind ?? (source ? 'screenshot' : 'evidence'),
          message:
            'Upload complete. Place it with ![caption](evidence:' + evidenceId + ') ' +
            'in the section markdown of konsulto_compose_finding / ' +
            'konsulto_append_to_section, or use konsulto_add_evidence_to_finding ' +
            'for an existing finding.',
        };
        if (!captured) return ok(payload);

        // Local grab: echo the image (downscaled) so the model can visually
        // verify the grab with the user BEFORE linking. A wrong grab stays an
        // unlinked evidence item — never client-visible.
        payload.source = captured.sourceDetail;
        if (captured.capturedPath) payload.capturedPath = captured.capturedPath;
        if (captured.ageSeconds !== undefined) {
          payload.sourceAge = `${formatAge(captured.ageSeconds)} ago`;
          if (captured.ageSeconds > 600) {
            payload.ageWarning =
              `This screenshot was taken ${formatAge(captured.ageSeconds)} ago — ` +
              'confirm with the user that it is the intended one.';
          }
        }
        payload.message =
          'Upload complete (NOT yet linked to a finding). Verify the echoed ' +
          'image below is the intended screenshot — confirm with the user if ' +
          'in doubt — then pass this evidenceId to ' +
          'konsulto_add_evidence_to_finding or konsulto_compose_finding. If ' +
          'it is the wrong image, simply do not link it.';
        const preview = await makeImagePreview(bytes, mimeType);
        if (!preview) {
          payload.previewUnavailable =
            'Could not render an image echo — verify via filename, size and age instead.';
        }
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(payload, null, 2) },
            ...(preview
              ? [{ type: 'image' as const, data: preview.data, mimeType: preview.mimeType }]
              : []),
          ],
        };
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_add_evidence_to_finding',
    'Put an already-uploaded image into an existing finding\'s body. Be ' +
      'precise about WHERE: `placeholder` replaces a template image ' +
      'placeholder ("[Insert screenshot of …]"), `afterText` inserts right ' +
      'after the step/paragraph containing that text. With neither, the image ' +
      'goes to the END of the section ("auto" walks poc → description → ' +
      'impact → remediation → end of finding). Read the finding first ' +
      '(konsulto_get_finding) to pick the spot. The result says where the ' +
      'image landed.',
    {
      findingId: z.string(),
      evidenceId: z.string().describe('Returned by konsulto_attach_evidence.'),
      caption: z.string().optional(),
      section: z
        .string()
        .optional()
        .describe(
          `${SECTION_DESCRIPTION} Or use "auto" (default) to walk poc → description → impact → remediation → end-of-doc.`,
        ),
      placeholder: z
        .string()
        .optional()
        .describe(
          'Replace the image placeholder containing this text, e.g. "200 ' +
            'response" for "[Insert screenshot of the 200 response]".',
        ),
      afterText: z
        .string()
        .optional()
        .describe(
          'Insert right after the block (paragraph, list, code block) that ' +
            'contains this exact text snippet. Scoped to `section` when given.',
        ),
    },
    async ({ findingId, evidenceId, caption, section, placeholder, afterText }) => {
      try {
        const resolvedSection = section
          ? section.toLowerCase().trim() === 'auto'
            ? 'auto'
            : normalizeSection(section)
          : 'auto';
        const updated = (await client.post<any>(
          `/findings/${findingId}/evidence`,
          { evidenceId, caption, section: resolvedSection, placeholder, afterText },
        )) as any;
        return ok({
          findingId: String(updated._id ?? updated.id),
          ...(updated.placement ? { placement: updated.placement } : {}),
          ...(updated.unfilledPlaceholders?.length
            ? { unfilledPlaceholders: updated.unfilledPlaceholders }
            : {}),
          webUrl: client.webUrl(
            `/audits/${updated.auditId}/findings/${updated._id ?? updated.id}`,
          ),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Section edits
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_append_to_section',
    'Append markdown prose to a named section of a finding. Use this to add ' +
      'a paragraph or two without touching the rest of the finding. Content ' +
      'is markdown — paragraphs, lists, code blocks, links. The backend ' +
      'converts it to the finding\'s rich-text format. ' +
      IMAGE_ANCHOR_HELP,
    {
      findingId: z.string(),
      section: z.string().describe(SECTION_DESCRIPTION),
      content: z.string().min(1).describe('Markdown to append.'),
    },
    async ({ findingId, section, content }) => {
      try {
        const canonical = normalizeSection(section);
        const updated = (await client.patch<any>(
          `/findings/${findingId}/sections/${encodeURIComponent(canonical)}`,
          { action: 'append', content },
        )) as any;
        return ok({
          findingId: String(updated._id ?? updated.id),
          section: canonical,
          action: 'append',
          ...editOutcome(updated.edit),
          webUrl: client.webUrl(
            `/audits/${updated.auditId}/findings/${updated._id ?? updated.id}`,
          ),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_replace_section',
    'Replace the entire prose under a named section. The previous content ' +
      'is preserved on the audit trail (recoverable). Prefer ' +
      'konsulto_append_to_section unless the user explicitly wants to ' +
      'rewrite the section. Content is markdown. Use this to REORDER a ' +
      'section into a story: read it (konsulto_read_section), then send it ' +
      'back with each existing image line ![caption](…) moved to where it ' +
      'belongs — copy the image reference exactly as read. A replace that ' +
      'would lose an existing image is refused unless dropImages is true. ' +
      IMAGE_ANCHOR_HELP,
    {
      findingId: z.string(),
      section: z.string().describe(SECTION_DESCRIPTION),
      content: z.string().describe('Markdown that replaces the section\'s current prose.'),
      dropImages: z
        .boolean()
        .optional()
        .describe('Set true only when the user wants the section\'s existing images removed.'),
    },
    async ({ findingId, section, content, dropImages }) => {
      try {
        const canonical = normalizeSection(section);
        const updated = (await client.patch<any>(
          `/findings/${findingId}/sections/${encodeURIComponent(canonical)}`,
          { action: 'replace', content, ...(dropImages ? { dropImages: true } : {}) },
        )) as any;
        return ok({
          findingId: String(updated._id ?? updated.id),
          section: canonical,
          action: 'replace',
          ...editOutcome(updated.edit),
          webUrl: client.webUrl(
            `/audits/${updated.auditId}/findings/${updated._id ?? updated.id}`,
          ),
          message:
            'Section replaced. Previous prose is on the finding\'s auditTrail entry for recovery.',
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Scope + assets
  // ---------------------------------------------------------------------------

  server.tool(
    'konsulto_list_scope',
    'List the scope elements for an audit — what\'s authorized to be tested. ' +
      'Use to confirm targets are in-scope before recording findings against ' +
      'them. Defaults to the active audit.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
    },
    async ({ audit }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const scopes = (await client.get<any>(`/audits/${auditId}/scopes`)) as any;
        const items = Array.isArray(scopes) ? scopes : (scopes?.items ?? scopes?.data ?? []);
        return ok({
          auditId,
          scopes: items.map((s: any) => ({
            id: String(s._id ?? s.id),
            name: s.name,
            description: s.description,
            type: s.type ?? s.scopeType,
          })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_list_assets',
    'List assets in the audit (or tenant-wide if no audit filter). Returns ' +
      'name, type, identifiers (hostname/ip/url/cidr) so you can match ' +
      'evidence to the right asset. Use konsulto_link_asset to attach an ' +
      'asset to a finding.',
    {
      audit: z.string().optional().describe('Audit ID. Omit to list across the tenant.'),
      q: z.string().optional().describe('Search by name.'),
      limit: z.number().int().min(1).max(100).default(25).optional(),
    },
    async ({ audit, q, limit }) => {
      try {
        const params: Record<string, string> = {
          page: '1',
          limit: String(limit ?? 25),
        };
        if (audit) params.auditId = audit;
        else if (state.getActiveAudit()) params.auditId = state.getActiveAudit()!.id;
        if (q) params.search = q;
        const data = (await client.get<any>('/assets', { params })) as any;
        const items = (data?.items ?? data?.data ?? data ?? []) as any[];
        return ok({
          assets: items.map((a) => ({
            id: String(a._id ?? a.id),
            name: a.name,
            type: a.type,
            subtype: a.subtype,
            identifiers: a.identifiers ?? {},
            tags: a.tags ?? [],
          })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_create_asset',
    'Create a new asset in the active audit. Use when a scan or evidence ' +
      'reveals a host/URL/IP that isn\'t yet tracked. After creating, use ' +
      'konsulto_link_asset to attach it to a finding.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
      name: z.string().min(1).describe('Display name (hostname, URL, IAM role name, etc.)'),
      type: z
        .string()
        .describe('Asset type (e.g. "host", "url", "iam-role", "s3-bucket"). Free-form — Konsulto stores it as-is.'),
      identifiers: z
        .object({
          hostname: z.string().optional(),
          ip: z.string().optional(),
          url: z.string().optional(),
          cidr: z.string().optional(),
          cloudResourceId: z.string().optional(),
        })
        .optional()
        .describe('Network/cloud identifiers used for cross-referencing.'),
      tags: z.array(z.string()).optional(),
      description: z.string().optional(),
    },
    async ({ audit, name, type, identifiers, tags, description }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        const created = (await client.post<any>('/assets', {
          auditId,
          name,
          type,
          identifiers,
          tags,
          description,
        })) as any;
        return ok({
          asset: {
            id: String(created._id ?? created.id),
            name: created.name,
            type: created.type,
          },
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    'konsulto_link_asset',
    'Attach an asset to a finding. Tries to match an existing asset by name ' +
      '(case-insensitive substring); creates one if none matches. Then ' +
      'patches the finding\'s assets[] to include the reference. Use this ' +
      'when the user says "this finding affects acme.com:443" — the tool ' +
      'figures out whether to reuse an existing asset or make a new one.',
    {
      findingId: z.string(),
      assetHint: z
        .string()
        .describe('Asset name or identifier (hostname, URL, IP, etc.). Used for match-or-create.'),
      assetType: z
        .string()
        .optional()
        .default('host')
        .describe('Type to use when creating a new asset (host/url/ip/etc.).'),
    },
    async ({ findingId, assetHint, assetType }) => {
      try {
        const finding = (await client.get<any>(`/findings/${findingId}`)) as any;
        const auditId = String(finding?.auditId ?? '');

        // 1) Try to match an existing asset by name. Tenant-scoped via auth;
        // we use ?search= so the backend's text matching does the heavy lift.
        const data = (await client.get<any>('/assets', {
          params: { page: '1', limit: '5', search: assetHint, auditId },
        })) as any;
        const candidates = (data?.items ?? data?.data ?? data ?? []) as any[];
        const norm = assetHint.toLowerCase().trim();
        let asset =
          candidates.find((a) => String(a.name).toLowerCase() === norm) ??
          candidates.find((a) => String(a.name).toLowerCase().includes(norm)) ??
          null;

        // 2) Create if nothing matched.
        let created = false;
        if (!asset) {
          asset = (await client.post<any>('/assets', {
            auditId,
            name: assetHint,
            type: assetType ?? 'host',
          })) as any;
          created = true;
        }

        // 3) Patch the finding's assets[] to include this asset, dedupe by ref.
        // Keep only well-formed refs: a bare `{ _id }` left by an old compose
        // would make the backend reject the whole PUT.
        const existing = (Array.isArray(finding?.assets) ? finding.assets : [])
          .filter((a: any) => typeof a?.type === 'string' && typeof a?.ref === 'string')
          .map((a: any) => ({
            type: a.type,
            ref: a.ref,
            ...(a.endpoint ? { endpoint: a.endpoint } : {}),
          }));
        const assetId = String(asset._id ?? asset.id);
        const already = existing.some(
          (a: any) => String(a?.ref ?? '') === assetId,
        );
        let updatedFinding = finding;
        if (!already) {
          const newAssets = [
            ...existing,
            { type: asset.type ?? assetType ?? 'host', ref: assetId },
          ];
          updatedFinding = (await client.put<any>(`/findings/${findingId}`, {
            assets: newAssets,
          })) as any;
        }
        return ok({
          findingId: String(updatedFinding._id ?? updatedFinding.id),
          asset: {
            id: assetId,
            name: asset.name,
            type: asset.type,
            created,
            alreadyLinked: already,
          },
          webUrl: client.webUrl(`/audits/${auditId}/findings/${findingId}`),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  return server;
}

// ---------------------------------------------------------------------------
// Helpers — normalize tool result shape
// ---------------------------------------------------------------------------

// Success result. JSON-stringify the payload as the text content because
// MCP tool results are flat content arrays — the LLM parses the JSON
// string back into structure on its side. Keep keys stable.
function ok(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

// Error result. Surface the actionable message, NOT a stack trace. We mark
// isError so MCP-aware clients can distinguish; the LLM still sees the
// text in any case.
function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
  };
}

// What compose did with language + images, trimmed to what an agent acts on.
// Absent on older backends — then nothing is added.
function composeOutcome(compose: any): Record<string, unknown> {
  if (!compose || typeof compose !== 'object') return {};
  const out: Record<string, unknown> = {};
  if (compose.language) out.language = compose.language;
  if (compose.placements?.length) out.images = compose.placements;
  const notes: string[] = [];
  const fallback = (compose.placements ?? []).filter(
    (p: any) => p.placement === 'section' || p.placement === 'end-of-finding',
  );
  if (fallback.length) {
    notes.push(
      `${fallback.length} image(s) had no exact position and were appended at the ` +
        'end of a section — tell the user, or reorder with konsulto_replace_section.',
    );
  }
  if (compose.unfilledPlaceholders?.length) {
    out.unfilledPlaceholders = compose.unfilledPlaceholders;
    notes.push('Some image placeholders are still unfilled — ask the user for those screenshots.');
  }
  if (compose.unresolvedEvidenceIds?.length) {
    out.unresolvedEvidenceIds = compose.unresolvedEvidenceIds;
    notes.push('Some evidence ids were not found in this audit and were NOT added.');
  }
  if (compose.droppedImages) {
    notes.push(`${compose.droppedImages} external image link(s) were dropped — upload them as evidence instead.`);
  }
  if (notes.length) out.notes = notes;
  return out;
}

function editOutcome(edit: any): Record<string, unknown> {
  if (!edit || typeof edit !== 'object') return {};
  const out: Record<string, unknown> = {};
  if (edit.placedEvidenceIds?.length) out.imagesPlaced = edit.placedEvidenceIds;
  if (edit.unfilledPlaceholders?.length) out.unfilledPlaceholders = edit.unfilledPlaceholders;
  if (edit.droppedImages) {
    out.note = `${edit.droppedImages} image link(s) were dropped — only evidence anchors and images already in this finding are kept.`;
  }
  return out;
}

function defaultFilenameForKind(kind: string | undefined, ext: string): string {
  const base = kind ? kind.replace(/[^a-z0-9-]/gi, '-') : 'evidence';
  return `${base}-${Date.now()}.${ext}`;
}

// Render a finding's body.blocks as markdown for the LLM to read.
// Wrapped — tiptap-converter throws on malformed docs and a server returning
// junk shouldn't take down the read tool.
function renderBodyMarkdownSafe(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  try {
    return toMarkdown(withReadableImages(body as any));
  } catch {
    return '';
  }
}

// Extract the markdown for a single section of a finding's body. Walks
// the top-level content array, finds a heading whose lowercased text
// matches the requested canonical section (using the same alias logic as
// the backend's section-taxonomy.ts), and slices nodes from the heading
// to the next heading. Returns the markdown, or null when no matching
// heading exists in the doc.
function extractSectionMarkdown(body: any, sectionKey: string): string | null {
  if (!body?.content || !Array.isArray(body.content)) return null;

  const findHeading = (): number => {
    for (let i = 0; i < body.content.length; i++) {
      const node = body.content[i];
      if (node?.type !== 'heading') continue;
      const text = String(node?.content?.[0]?.text ?? '').toLowerCase().trim();
      if (sectionMatches(text, sectionKey)) return i;
    }
    return -1;
  };

  const headingIdx = findHeading();
  if (headingIdx < 0) return null;

  let endIdx = body.content.length;
  for (let i = headingIdx + 1; i < body.content.length; i++) {
    if (body.content[i]?.type === 'heading') {
      endIdx = i;
      break;
    }
  }

  const slice = body.content.slice(headingIdx, endIdx);
  try {
    return toMarkdown(withReadableImages({ type: 'doc', content: slice }));
  } catch {
    return '';
  }
}

// Mirrors the backend's headingMatchesSection in section-taxonomy.ts.
// Inlined here to keep the MCP free of cross-repo imports.
function sectionMatches(headingText: string, sectionKey: string): boolean {
  const norm = headingText.toLowerCase().trim();
  const exact = SECTION_ALIASES[norm];
  if (exact === sectionKey) return true;
  // Custom sections are addressed by their heading text.
  if (norm === sectionKey.toLowerCase().trim()) return true;

  switch (sectionKey) {
    case 'poc':
      return (
        norm.includes('reproduce') ||
        norm.includes('proof of concept') ||
        norm.includes('poc') ||
        norm.includes('steps')
      );
    case 'description':
      return norm.includes('description') || norm.includes('summary');
    case 'impact':
      return norm.includes('impact');
    case 'remediation':
      return (
        norm.includes('remediation') ||
        norm.includes('recommendation') ||
        norm.includes('mitigation') ||
        norm.includes('solution') ||
        norm.includes('fix')
      );
    case 'references':
      return (
        norm.includes('reference') ||
        norm.includes('link') ||
        norm.includes('source')
      );
    default:
      return false;
  }
}

function guessMimeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.log') || lower.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}
