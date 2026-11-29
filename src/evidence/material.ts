// Gather the raw material for one finding from a folder and/or a file list:
// screenshots (to upload) and text files (to read). Pure local work — no API
// calls. Every path goes through the evidence guard, so secrets, hidden
// files, devices and oversized files are skipped, never read.

import { readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, extname, join, resolve } from 'node:path';
import { ToolError } from '../errors/agent-actionable.js';
import { vetEvidencePath } from '../security/evidence-path.js';

export const MAX_IMAGES = 24;
export const MAX_TEXT_FILES = 20;
// Per-file and total budgets for text handed to the model.
export const MAX_TEXT_CHARS = 12_000;
export const MAX_TOTAL_TEXT_CHARS = 60_000;
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FOLDER_ENTRIES = 500;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const TEXT_EXT = new Set([
  '.txt', '.log', '.md', '.json', '.xml', '.html', '.htm', '.http', '.req', '.res',
  '.request', '.response', '.csv', '.yaml', '.yml', '.out', '.nmap', '.gnmap', '.har',
  '.curl', '.sh', '.py', '.js', '.ts', '.sql', '.conf', '.ini', '.headers', '.raw',
]);

export type ImageFile = { name: string; path: string; bytes: Buffer };
export type TextFile = { name: string; content: string; truncated: boolean };
export type Skipped = { name: string; reason: string };
export type Material = { images: ImageFile[]; texts: TextFile[]; skipped: Skipped[] };

// "2-b.png" before "10-a.png": numbered screenshots keep the tester's order.
const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare;

async function listFolder(folder: string): Promise<string[]> {
  let info;
  try {
    info = await stat(folder);
  } catch {
    throw new ToolError(`Folder not found: ${folder}`);
  }
  if (!info.isDirectory()) throw new ToolError(`Not a folder: ${folder} — pass it in \`files\` instead.`);
  const entries = await readdir(folder, { withFileTypes: true });
  if (entries.length > MAX_FOLDER_ENTRIES) {
    throw new ToolError(
      `${folder} has ${entries.length} entries — too many for one finding. ` +
        'Point at the folder that holds just this finding\'s material, or pass `files`.',
    );
  }
  // One finding = one flat folder. Sub-folders are not walked.
  return entries
    .filter((e) => !e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort(byName)
    .map((name) => join(folder, name));
}

function looksLikeText(buf: Buffer): boolean {
  const head = buf.subarray(0, 4096);
  return !head.includes(0);
}

export async function gatherMaterial(input: { folder?: string; files?: string[] }): Promise<Material> {
  const paths: string[] = [];
  if (input.folder) paths.push(...(await listFolder(resolve(input.folder))));
  // Explicit files keep the order the caller gave them.
  for (const f of input.files ?? []) paths.push(resolve(f));
  if (!paths.length) throw new ToolError('No files found. Pass a `folder` with the material, or `files`.');

  const out: Material = { images: [], texts: [], skipped: [] };
  const seen = new Set<string>();
  let textBudget = MAX_TOTAL_TEXT_CHARS;

  for (const p of paths) {
    const name = basename(p);
    const skip = (reason: string) => out.skipped.push({ name, reason });
    let vetted: { path: string; size: number };
    try {
      vetted = await vetEvidencePath(p);
    } catch (err) {
      skip(err instanceof Error ? err.message.replace(/\. If the user really.*$/, '') : String(err));
      continue;
    }
    const ext = extname(name).toLowerCase();
    const isImage = IMAGE_EXT.has(ext);
    if (isImage && out.images.length >= MAX_IMAGES) {
      skip(`over the limit of ${MAX_IMAGES} images per finding`);
      continue;
    }
    if (!isImage && vetted.size > MAX_TEXT_FILE_BYTES) {
      skip('too large to read as text — attach it with konsulto_attach_evidence if it is needed');
      continue;
    }
    const bytes = await readFile(vetted.path);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (seen.has(hash)) {
      skip('identical to another file');
      continue;
    }
    seen.add(hash);

    if (isImage) {
      out.images.push({ name, path: vetted.path, bytes });
      continue;
    }
    if (!TEXT_EXT.has(ext) && !looksLikeText(bytes)) {
      skip('not an image or a text file — attach it with konsulto_attach_evidence if it is needed');
      continue;
    }
    if (out.texts.length >= MAX_TEXT_FILES || textBudget <= 0) {
      skip('over the text limit for one finding');
      continue;
    }
    const full = bytes.toString('utf8');
    const take = Math.min(MAX_TEXT_CHARS, textBudget);
    out.texts.push({ name, content: full.slice(0, take), truncated: full.length > take });
    textBudget -= Math.min(full.length, take);
  }
  return out;
}
