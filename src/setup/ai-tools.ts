import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Adds the Konsulto server to the AI tools found on this computer. Never holds
// a token: every tool runs the same command, which reads the credentials file.
// A tool that already has a "konsulto" server is left exactly as it is, and a
// settings file that can't be read safely is not touched.

const NAME = 'konsulto';
export const SERVER = { command: 'npx', args: ['-y', '@konsulto/mcp@latest'] };

export type SetupResult = {
  tool: string;
  outcome: 'added' | 'already' | 'failed';
  // What to do now, or by hand when it failed.
  note?: string;
};

type FileTool = { tool: string; folder: string; file: string; key: 'mcpServers' | 'servers'; entry: object; after: string };

function appData(name: string): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', name);
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), name);
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), name);
}

const fileTools = (): FileTool[] => [
  {
    tool: 'Claude Desktop',
    folder: appData('Claude'),
    file: 'claude_desktop_config.json',
    key: 'mcpServers',
    entry: SERVER,
    after: 'quit it and open it again',
  },
  {
    tool: 'Cursor',
    folder: join(homedir(), '.cursor'),
    file: 'mcp.json',
    key: 'mcpServers',
    entry: SERVER,
    after: 'turn "konsulto" on under Settings, MCP',
  },
  {
    tool: 'VS Code',
    folder: join(appData('Code'), 'User'),
    file: 'mcp.json',
    key: 'servers',
    entry: { type: 'stdio', ...SERVER },
    after: 'reload the window; needs GitHub Copilot with MCP on',
  },
];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function addToFile(t: FileTool): SetupResult {
  const path = join(t.folder, t.file);
  const byHand = `add this to ${path}: ${JSON.stringify({ [t.key]: { [NAME]: t.entry } })}`;
  try {
    const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
    // Comments or a mistake in the file: JSON.parse throws and it stays as it is.
    const settings: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (!isObject(settings)) return { tool: t.tool, outcome: 'failed', note: byHand };
    const servers = settings[t.key] ?? {};
    if (!isObject(servers)) return { tool: t.tool, outcome: 'failed', note: byHand };
    if (NAME in servers) return { tool: t.tool, outcome: 'already' };
    writeWhole(path, JSON.stringify({ ...settings, [t.key]: { ...servers, [NAME]: t.entry } }, null, 2) + '\n');
    return { tool: t.tool, outcome: 'added', note: t.after };
  } catch {
    return { tool: t.tool, outcome: 'failed', note: byHand };
  }
}

// All of it or nothing: a stop in the middle must not leave half a settings
// file. A link (people keep these in a dotfiles folder) stays a link.
function writeWhole(path: string, text: string): void {
  const exists = existsSync(path);
  const target = exists ? realpathSync(path) : path;
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.konsulto-${process.pid}`;
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: exists ? statSync(target).mode & 0o777 : 0o600 });
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

// Claude Code keeps its settings itself, so it is asked to add the server.
function addToClaudeCode(): SetupResult | null {
  // Its commands are .cmd files on Windows, which only a shell runs. Every
  // argument here is fixed text.
  const run = (args: string[]) => spawnSync('claude', args, { encoding: 'utf8', timeout: 30_000, shell: process.platform === 'win32', cwd: homedir() });
  const version = run(['--version']);
  if (version.error || version.status !== 0) return null;
  const tool = 'Claude Code';
  if (run(['mcp', 'get', NAME]).status === 0) return { tool, outcome: 'already' };
  const command = [...(process.platform === 'win32' ? ['cmd', '/c'] : []), SERVER.command, ...SERVER.args];
  const add = ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', NAME, '--', ...command];
  if (run(add).status === 0) return { tool, outcome: 'added', note: 'new sessions have it' };
  return { tool, outcome: 'failed', note: `run: claude ${add.join(' ')}` };
}

export function setUpAiTools(): SetupResult[] {
  const code = addToClaudeCode();
  return [...(code ? [code] : []), ...fileTools().filter((t) => existsSync(t.folder)).map(addToFile)];
}
