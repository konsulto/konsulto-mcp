import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ApiClient } from '../auth/api-client.js';
import { ToolError } from '../errors/agent-actionable.js';
import { errResult, ok } from './result.js';

const RESULTS = ['fixed', 'partially_fixed', 'not_fixed'] as const;
export type RetestResult = (typeof RESULTS)[number];

type Status = { key: string; semantic?: string; archived?: boolean; order?: number };

/** Said by every tool that can change a status, so that a retest is not recorded as a status alone. */
export const RETEST_HELP =
  'After a client\'s fix was checked, use konsulto_record_retest instead: a status ' +
  'alone leaves no record of the retest.';

/** The retests of a finding, oldest first, as an agent needs them. */
export function retestsOf(finding: any) {
  const history = Array.isArray(finding?.severityHistory) ? finding.severityHistory : [];
  return history
    .filter((r: any) => r?.trigger === 'retest')
    .map((r: any, i: number) => ({
      round: typeof r.round === 'number' ? r.round : i + 1,
      result: r.outcome,
      seen: r.reason,
      at: r.at,
      ...(r.from !== r.to ? { severityBefore: r.from, severityAfter: r.to } : {}),
      ...(r.byAgent ? { byAgent: true } : {}),
    }));
}

/**
 * The status after a retest, as the retest screen of the web app decides it:
 * fixed closes, partly fixed mitigates, and not fixed opens again what was closed.
 */
export function statusAfter(result: RetestResult, now: Status, all: Status[]): string {
  const pick = (semantic: string) =>
    now.semantic === semantic ? now.key : all.find((s) => s.semantic === semantic)?.key;
  if (result === 'fixed') return pick('resolved') ?? pick('mitigated') ?? now.key;
  if (result === 'partially_fixed') return pick('mitigated') ?? now.key;
  return ['mitigated', 'resolved'].includes(now.semantic ?? '') ? (pick('active') ?? now.key) : now.key;
}

export function registerRecordRetest(server: McpServer, { client }: { client: ApiClient }) {
  const id = (what: string) => z.string().regex(/^[0-9a-f]{24}$/i, `${what} id must be 24 hex characters`);

  server.tool(
    'konsulto_record_retest',
    'Record the result of a retest: the client says a finding was fixed, and it ' +
      'was checked again. Adds a round to the finding\'s retests and moves its status ' +
      '(fixed closes it, partially_fixed mitigates it, not_fixed opens it again). The ' +
      'finding\'s own text stays as it was found: do NOT write the retest into its sections. ' +
      'Read the finding first (konsulto_get_finding) for what was found and the earlier ' +
      'rounds. Record only what was really checked, never a guess. TWO STEPS: call without ' +
      'confirmRound for a preview, show it to the user, and only after they agree call again ' +
      'with the same values and confirmRound. A recorded round cannot be changed.',
    {
      findingId: id('finding'),
      result: z.enum(RESULTS),
      seen: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe('What was tried and what happened this time, in plain text. At most 500 characters.'),
      severityLeft: z
        .enum(['critical', 'high', 'medium', 'low', 'informative'])
        .optional()
        .describe('Only for partially_fixed: how severe what remains is. Omit when it is unchanged. The finding\'s impact and likelihood move to match it.'),
      evidence: z
        .array(z.object({ evidenceId: id('evidence'), caption: z.string().max(500).optional() }))
        .max(10)
        .optional()
        .describe('Proof from the retest, uploaded with konsulto_attach_evidence. Added to the finding.'),
      confirmRound: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Leave unset for the preview. Set to the preview\'s `round` ONLY after the user agreed to it.'),
    },
    async ({ findingId, result, seen, severityLeft, evidence, confirmRound }) => {
      try {
        if (severityLeft && result !== 'partially_fixed') {
          throw new ToolError('severityLeft is only for partially_fixed. Leave it out.');
        }
        const [finding, list] = (await Promise.all([
          client.get<any>(`/findings/${findingId}`),
          client.get<any>('/finding-statuses'),
        ])) as any[];
        const statuses = ((list?.data ?? list ?? []) as Status[])
          .filter((s) => !s.archived)
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        const now: Status = {
          key: finding.status,
          semantic: finding.statusSemantic ?? statuses.find((s) => s.key === finding.status)?.semantic,
        };
        const status = statusAfter(result, now, statuses);
        const severity = severityLeft ?? finding.severity;
        const before = retestsOf(finding);
        const round = Math.max(0, ...before.map((r: { round: number }) => r.round)) + 1;
        const webUrl = client.webUrl(`/audits/${finding.auditId}/findings/${findingId}`);
        const summary = {
          finding: { id: findingId, title: finding.title },
          round,
          result,
          seen,
          status: { from: now.key, to: status },
          severity: { from: finding.severity, to: severity },
        };

        if (confirmRound === undefined) {
          return ok({
            preview: true,
            recorded: false,
            ...summary,
            images: evidence?.length ?? 0,
            earlierRounds: before,
            webUrl,
            message:
              'NOTHING was recorded. Show this to the user and ask them to confirm. ' +
              `Then call again with the same values and confirmRound: ${round}.`,
          });
        }
        if (confirmRound !== round) {
          throw new ToolError(
            `Nothing was recorded: the next round of this finding is ${round}, not ${confirmRound}. ` +
              'Someone may have recorded a retest since the preview, or this one is already recorded. ' +
              'Read the finding again, and preview again only if a round is still missing.',
          );
        }

        const updated = (await client.put<any>(`/findings/${findingId}`, {
          retestOutcome: result,
          severityChangeReason: seen,
          ...(status !== now.key ? { status } : {}),
          ...(severity !== finding.severity ? { severity } : {}),
        })) as any;
        if (!retestsOf(updated).some((r: { round: number }) => r.round === round)) {
          throw new ToolError(
            'This Konsulto did not keep the retest round. Its status may have changed: ' +
              'check the finding, and record the retest in the web app.',
          );
        }

        // The round is what matters, so it comes first: an image that fails does not lose it.
        const failed: Array<{ evidenceId: string; reason: string }> = [];
        for (const { evidenceId, caption } of evidence ?? []) {
          try {
            await client.post(`/findings/${findingId}/evidence`, { evidenceId, caption, section: 'auto' });
          } catch (err) {
            failed.push({ evidenceId, reason: err instanceof Error ? err.message : String(err) });
          }
        }
        return ok({
          recorded: true,
          ...summary,
          ...(evidence?.length ? { imagesAdded: evidence.length - failed.length } : {}),
          ...(failed.length
            ? {
                imagesFailed: failed,
                note:
                  'The round IS recorded: do not record it again. Add the missing images ' +
                  'with konsulto_add_evidence_to_finding.',
              }
            : {}),
          webUrl,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
