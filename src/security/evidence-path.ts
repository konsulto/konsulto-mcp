// Guard for konsulto_attach_evidence's `filePath`.
//
// The path is chosen by an LLM that reads untrusted content (scan output,
// web pages, client files). Without a guard, injected text could make it
// "attach" ~/.ssh/id_rsa or the Konsulto token file as evidence — uploading a
// secret into an audit that other people, and client reports, can see.

import { lstat, realpath } from 'node:fs/promises';
import { basename, sep } from 'node:path';
import { ToolError } from '../errors/agent-actionable.js';

// Generous for screenshots, logs and scan exports; small enough that a
// mistaken path can't exhaust memory.
export const MAX_EVIDENCE_BYTES = 50 * 1024 * 1024;

const SECRET_DIRS = new Set([
  '.ssh', '.aws', '.gnupg', '.gpg', '.konsulto', '.kube', '.docker', '.azure',
  '.config', '.password-store', '.claude', 'keychains',
]);
const SECRET_NAMES =
  /^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\..+)?|\.?env(\..+)?|\.npmrc|\.netrc|\.pgpass|\.git-credentials|kubeconfig|known_hosts|authorized_keys|shadow|passwd|master\.key|secrets?\.(json|ya?ml|toml))$/i;
const SECRET_EXTENSIONS = /\.(pem|key|p12|pfx|jks|keystore|kdbx|ovpn|asc|gpg)$/i;

function refuse(why: string): never {
  throw new ToolError(
    `Refusing to upload this file as evidence: ${why}. If the user really wants ` +
      'this exact file attached, ask them to copy it to a normal folder first.',
  );
}

// Resolve + vet a path before it is read. Returns the real path and size.
export async function vetEvidencePath(input: string): Promise<{ path: string; size: number }> {
  let real: string;
  try {
    // Symlinks are resolved first so a link can't smuggle a protected file.
    real = await realpath(input);
  } catch {
    throw new ToolError(`File not found: ${input}`);
  }
  const info = await lstat(real);
  if (!info.isFile()) refuse('it is not a regular file');
  if (info.size > MAX_EVIDENCE_BYTES) {
    refuse(`it is ${Math.round(info.size / 1048576)} MB (limit ${MAX_EVIDENCE_BYTES / 1048576} MB)`);
  }
  if (info.size === 0) refuse('it is empty');

  const segments = real.split(sep).filter(Boolean);
  const name = basename(real);
  const hidden = segments.find((s) => s.startsWith('.') && s !== '.' && s !== '..');
  if (hidden) refuse(`it is inside a hidden file or folder ("${hidden}")`);
  const secretDir = segments.slice(0, -1).find((s) => SECRET_DIRS.has(s.toLowerCase()));
  if (secretDir) refuse(`it is inside a credentials folder ("${secretDir}")`);
  if (SECRET_NAMES.test(name) || SECRET_EXTENSIONS.test(name)) {
    refuse('it looks like a credential or key file');
  }
  return { path: real, size: info.size };
}
