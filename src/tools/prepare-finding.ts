// konsulto_prepare_finding — the groundwork for writing one finding from a
// folder of raw material, in a single call: upload the screenshots, read the
// notes / request dumps, and hand the model everything it needs (image
// previews it can look at, evidence ids, the audit's section layout and
// language, matching templates). The model then writes the finding with
// konsulto_compose_finding. This tool never creates a finding.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiClient } from '../auth/api-client.js';
import { makeImagePreview } from '../capture/local-capture.js';
import { SessionState } from '../context/session-state.js';
import { ToolError } from '../errors/agent-actionable.js';
import { gatherMaterial, MAX_IMAGES } from '../evidence/material.js';
import { guessMimeFromName, uploadEvidence } from '../evidence/upload.js';
import { MATRIX_HELP } from './grade.js';
import { errResult } from './result.js';

type Block =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

const NEXT_STEPS =
  'NEXT — write the finding and create it with ONE konsulto_compose_finding call:\n' +
  '1. Look at every image preview below and read the text files. Work out the story: ' +
  'what was done, in what order, what each screenshot proves.\n' +
  '2. Write each section listed in `format.sections`, using its `key`, in the language ' +
  'in `format.language`. The finding\'s name goes only in `title`, never as a section or a heading.\n' +
  '3. In the PoC, tell it as steps: step text, then its screenshot on its own line as ' +
  '![short caption](evidence:<evidenceId>), then the next step. Put requests, responses ' +
  'and commands from the text files in fenced code blocks between the steps. Use each ' +
  'image once, where it belongs; leave out images that add nothing.\n' +
  '4. If `templates` has a good match, pass its id as templateId and adapt it instead ' +
  'of writing from scratch.\n' +
  '5. Judge impactLevel and likelihood, and tell the user why, with the severity they ' +
  `give — they confirm it. ${MATRIX_HELP}\n` +
  '6. After composing, check the response for unmatchedSections, unfilledPlaceholders ' +
  'and droppedImages, fix any, and give the user the webUrl to review.\n' +
  'Nothing has been created yet: the images are uploaded but not attached to a finding.';

export function registerPrepareFinding(
  server: McpServer,
  deps: { client: ApiClient; state: SessionState },
): void {
  const { client, state } = deps;

  server.tool(
    'konsulto_prepare_finding',
    'START HERE when the user has a folder (or a set of files) with the raw ' +
      'material for ONE finding — screenshots, request/response dumps, notes, tool ' +
      'output — and wants a finding written from it. One call uploads every ' +
      'screenshot, reads the text files, and returns: an image preview + evidenceId ' +
      'per screenshot, the text content, the audit\'s section format and language, ' +
      'and matching finding templates. Then write the finding with ' +
      'konsulto_compose_finding. Replaces calling konsulto_get_finding_format, ' +
      'konsulto_search_templates and konsulto_attach_evidence one by one. It does ' +
      'NOT create a finding. For a single pasted or clipboard image, use ' +
      'konsulto_attach_evidence instead.',
    {
      audit: z.string().optional().describe('Audit ID. Defaults to active audit.'),
      folder: z
        .string()
        .optional()
        .describe(
          'Folder holding this finding\'s material. Files are taken in name order ' +
            '(01-login.png, 02-payload.png…); sub-folders and hidden files are ignored.',
        ),
      files: z
        .array(z.string())
        .max(60)
        .optional()
        .describe('Explicit file paths, in the order they should be read. Use with or instead of `folder`.'),
      about: z
        .string()
        .max(300)
        .optional()
        .describe(
          'What the finding is, in a few words (e.g. "reflected XSS in search"). ' +
            'Used to look up matching finding templates.',
        ),
      language: z
        .string()
        .optional()
        .describe('Language code to author in ("he", "en"). Defaults to the audit\'s language.'),
    },
    async ({ audit, folder, files, about, language }) => {
      try {
        const auditId = state.resolveAuditId(audit);
        if (!folder && !files?.length) {
          throw new ToolError('Pass `folder` or `files` — the material for the finding.');
        }
        const material = await gatherMaterial({ folder, files });
        if (!material.images.length && !material.texts.length) {
          throw new ToolError(
            'Nothing usable was found. Skipped: ' +
              material.skipped.map((s) => `${s.name} (${s.reason})`).join('; '),
          );
        }

        // Format first: a wrong audit / missing permission fails before any upload.
        const params: Record<string, string> = { auditId };
        if (language) params.language = language;
        const format = (await client.get<any>('/findings/compose-format', { params })) as any;

        let templates: any[] = [];
        if (about?.trim()) {
          try {
            const data = (await client.get<any>('/finding-templates', {
              params: { slim: '1', page: '1', limit: '5', search: about.trim() },
            })) as any;
            const items = data?.items ?? data?.data ?? data ?? [];
            templates = (Array.isArray(items) ? items : []).map((t: any) => ({
              id: t._id ?? t.id,
              title: t.title,
              severity: t.severity,
              summary: t.summary,
            }));
          } catch {
            // Template lookup is a convenience — never block the finding on it.
          }
        }

        const images: Array<Record<string, unknown>> = [];
        const previews: Block[] = [];
        const failed: Array<{ name: string; reason: string }> = [];
        for (const img of material.images) {
          const mimeType = guessMimeFromName(img.name);
          let evidenceId: string;
          try {
            evidenceId = await uploadEvidence(client, auditId, {
              bytes: img.bytes,
              filename: img.name,
              mimeType,
            });
          } catch (err) {
            failed.push({ name: img.name, reason: err instanceof Error ? err.message : String(err) });
            continue;
          }
          const n = images.length + 1;
          const preview = await makeImagePreview(img.bytes, mimeType);
          images.push({
            n,
            filename: img.name,
            evidenceId,
            anchor: `![caption](evidence:${evidenceId})`,
            ...(preview ? {} : { preview: 'unavailable — go by the filename and the text files' }),
          });
          if (preview) {
            previews.push(
              { type: 'text', text: `Image ${n} — ${img.name} — evidence:${evidenceId}` },
              { type: 'image', data: preview.data, mimeType: preview.mimeType },
            );
          }
        }

        const payload = {
          auditId,
          format,
          templates,
          images,
          textFiles: material.texts.map((t) => ({
            filename: t.name,
            ...(t.truncated ? { truncated: true } : {}),
            content: t.content,
          })),
          ...(material.skipped.length ? { skipped: material.skipped } : {}),
          ...(failed.length ? { uploadFailed: failed } : {}),
          limits: { maxImages: MAX_IMAGES },
          next: NEXT_STEPS,
        };
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(payload, null, 2) },
            ...previews,
          ],
        };
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
