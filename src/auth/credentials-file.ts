import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';

export const DEFAULT_ENDPOINT = 'https://api.konsulto.io';

export const credentialsPath = (profile?: string): string =>
  join(homedir(), '.konsulto', profile ? `credentials.${profile}` : 'credentials');

// Writes the file only its owner can read (directory 0700, file 0600). The
// endpoint is left out when it is the default, keeping the file minimal.
export function saveCredentials(filePath: string, token: string, endpoint?: string): void {
  const doc: Record<string, string> = { token };
  if (endpoint && endpoint !== DEFAULT_ENDPOINT) doc.endpoint = endpoint;
  mkdirSync(join(homedir(), '.konsulto'), { recursive: true, mode: 0o700 });
  // A file that others could read is closed before the token goes in.
  if (existsSync(filePath)) chmodSync(filePath, 0o600);
  writeFileSync(filePath, stringifyYaml(doc), { mode: 0o600 });
  // writeFileSync's mode is masked by umask and only applies on creation,
  // so chmod explicitly — this also tightens an overwritten loose-mode file.
  chmodSync(filePath, 0o600);
}
