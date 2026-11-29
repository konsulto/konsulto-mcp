// Upload bytes as an evidence attachment on an audit. Shared by
// konsulto_attach_evidence and konsulto_prepare_finding.

import axios from 'axios';
import { ApiClient } from '../auth/api-client.js';
import { ToolError } from '../errors/agent-actionable.js';

export function guessMimeFromName(name: string): string {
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

// Returns the evidenceId to reference the upload by.
export async function uploadEvidence(
  client: ApiClient,
  auditId: string,
  file: { bytes: Buffer; filename: string; mimeType: string },
): Promise<string> {
  // 1) Presigned URL. `purpose` is an API enum ('evidence.attachment' or
  // 'editor.derived') — NOT a render hint. The MCP only ever creates evidence
  // attachments; editor.derived is for AI-editor artifacts it doesn't expose.
  const presign = (await client.post<any>('/attachments/presign-upload', {
    filename: file.filename,
    mimeType: file.mimeType,
    size: file.bytes.byteLength,
    auditId,
    purpose: 'evidence.attachment',
  })) as any;
  if (!presign?.uploadUrl) {
    throw new ToolError('Backend did not return a presigned uploadUrl');
  }

  // 2) PUT to storage. A bare axios call on purpose: the presigned URL is on
  // another host and must NOT receive the Konsulto bearer token.
  await axios.put(presign.uploadUrl, file.bytes, {
    headers: { 'Content-Type': file.mimeType, ...(presign.requiredHeaders ?? {}) },
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    maxRedirects: 0,
  });

  // 3) presign-upload creates BOTH an Attachment (raw file metadata) and an
  // EvidenceItem (tenant- and audit-scoped wrapper). evidenceItemId is the
  // canonical id: it is what add-evidence-to-finding / compose look up to
  // validate ownership. The other fields are fallbacks for older backends.
  const evidenceId =
    presign.evidenceItemId ?? presign.attachmentId ?? presign.evidenceId ?? presign.id ?? null;
  if (!evidenceId) {
    throw new ToolError(
      'Upload succeeded but the backend did not return an evidence ID. ' +
        'Expected `evidenceItemId` in the presign-upload response.',
    );
  }
  return String(evidenceId);
}
