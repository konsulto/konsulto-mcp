import axios from 'axios';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ENDPOINT, credentialsPath, saveCredentials } from './auth/credentials-file.js';
import { certificateProblem } from './security/certificate.js';
import { assertSafeEndpoint } from './security/endpoint.js';
import { SERVER, setUpAiTools } from './setup/ai-tools.js';

// `connect` — sign this computer in through the browser, with no token to see
// or copy (RFC 8252 loopback redirect + PKCE), then add the server to the AI
// tools found here. `login` with a token goes on working beside it.

const WAIT_MS = 5 * 60_000;

type Options = { endpoint: string; app: string; tools: boolean; browser: boolean };
type Granted = { token: string; name?: string; expiresAt?: string; workspace?: { name?: string } };

class ConnectError extends Error {}

const TOO_MANY = 'Too many tries from your network. Wait a minute and run the command again.';

const REFUSED: Record<string, string> = {
  access_denied: 'You chose not to connect. Nothing was changed.',
  not_enabled: 'AI agents are not turned on for your firm. An administrator can ask Konsulto to turn them on.',
  forbidden: 'Your role may not connect an AI agent. An administrator can allow it.',
};

function parse(args: string[]): Options {
  let endpoint: string | undefined;
  let app: string | undefined;
  let tools = true;
  let browser = true;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2);
    const value = () => {
      const v = inline ?? args[++i];
      if (!v) throw new ConnectError(`${flag} needs an address.`);
      return v;
    };
    if (flag === '--endpoint' || flag === '-e') endpoint = value();
    else if (flag === '--app') app = value();
    else if (flag === '--no-setup') tools = false;
    else if (flag === '--no-browser') browser = false;
    else throw new ConnectError(`Unknown option: ${flag}\nUsage: npx @konsulto/mcp connect [--endpoint <url>] [--app <url>] [--no-setup] [--no-browser]`);
  }
  const api = assertSafeEndpoint(endpoint ?? DEFAULT_ENDPOINT, '--endpoint');
  // api.konsulto.io → app.konsulto.io, as links to the web app are made elsewhere.
  const web = assertSafeEndpoint(app ?? process.env.KONSULTO_APP_URL ?? api.replace(/\/\/api\./, '//app.'), '--app');
  return { endpoint: api, app: web, tools, browser };
}

export async function runConnect(args: string[]): Promise<void> {
  try {
    await connect(parse(args));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

async function connect({ endpoint, app, tools, browser }: Options): Promise<void> {
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const profile = process.env.KONSULTO_PROFILE?.trim();
  const file = credentialsPath(profile);

  // Everything the agent reads and writes goes there from now on.
  if (endpoint !== DEFAULT_ENDPOINT) console.log(`Server: ${endpoint} (not Konsulto's usual address; go on only if your firm gave it to you)\n`);
  await assertKnowsConnect(endpoint);
  const granted = await askInBrowser({ endpoint, app, browser, verifier, state, file });

  const firm = plain(granted.workspace?.name);
  const name = plain(granted.name);
  const until = plain(granted.expiresAt).slice(0, 10);
  console.log(`\nConnected${firm ? ` to ${firm}` : ''}${name ? ` as "${name}"` : ''}.`);
  if (until) console.log(`Works until ${until}. Then run this command again.`);
  if (process.env.KONSULTO_TOKEN) console.log('Note: KONSULTO_TOKEN is set in this terminal, and it is used instead of what was saved now.');

  if (!tools) return;
  const done = setUpAiTools();
  console.log('');
  for (const r of done) {
    const said = r.outcome === 'added' ? '✓ added' : r.outcome === 'already' ? '✓ was already set up' : '✗ not added';
    console.log(`${said}: ${r.tool}${r.note ? ` (${r.note})` : ''}`);
  }
  if (!done.length) console.log(`No AI tool that we know was found. In your tool, add a server that runs: ${SERVER.command} ${SERVER.args.join(' ')}`);
}

// Opens the web app and waits for its answer on a port of this computer only.
function askInBrowser(o: { endpoint: string; app: string; browser: boolean; verifier: string; state: string; file: string }): Promise<Granted> {
  return new Promise((resolve, reject) => {
    let answered = false;
    let redirectUri = '';
    const server: Server = createServer((req, res) => {
      const at = req.url ?? '/';
      const url = new URL(at.startsWith('/callback?') ? at : '/', 'http://127.0.0.1');
      // Anything without the state of this run is not our page.
      if (req.method !== 'GET' || url.pathname !== '/callback' || url.searchParams.get('state') !== o.state || answered) {
        res.writeHead(404, { Connection: 'close' }).end();
        return;
      }
      answered = true;
      const finish = (result: 'yes' | 'no' | 'failed', then: () => void) => {
        res.writeHead(302, { Location: `${o.app}/connect-agent?done=${result}`, 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(() => {
          stop();
          then();
        });
      };
      const code = url.searchParams.get('code');
      if (!code) {
        const why = url.searchParams.get('error') ?? '';
        finish('no', () => reject(new ConnectError(REFUSED[why] ?? 'The browser did not approve the connection.')));
        return;
      }
      exchange(o.endpoint, { code, codeVerifier: o.verifier, redirectUri })
        .then((granted) => {
          // Saved before the page says it worked.
          saveCredentials(o.file, granted.token, o.endpoint);
          finish('yes', () => resolve(granted));
        })
        .catch((err) => finish('failed', () => reject(err)));
    });
    const timer = setTimeout(() => {
      stop();
      reject(new ConnectError('No answer from the browser in five minutes. Run the command again.'));
    }, WAIT_MS);
    const stop = () => {
      clearTimeout(timer);
      server.close();
    };
    server.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      const page = new URL(`${o.app}/connect-agent`);
      page.searchParams.set('challenge', createHash('sha256').update(o.verifier).digest('base64url'));
      page.searchParams.set('redirect_uri', redirectUri);
      page.searchParams.set('state', o.state);
      page.searchParams.set('device', deviceName());
      console.log('Approve the connection in your browser. If it did not open, use this address on this computer:\n');
      console.log(page.href);
      if (o.browser) openBrowser(page.href);
    });
  });
}

const unreachable = (endpoint: string, err: unknown): ConnectError =>
  new ConnectError(certificateProblem(err, endpoint) ?? `Could not reach ${endpoint}. Check your connection and run the command again.`);

// A server from before `connect` has no such route: say so now, not after five
// minutes of waiting for a page that is not there. An empty request is a 400
// where the route exists.
async function assertKnowsConnect(endpoint: string): Promise<void> {
  let status: number;
  try {
    ({ status } = await axios.post(`${endpoint}/mcp/connect/token`, {}, { timeout: 30_000, maxRedirects: 0, validateStatus: () => true }));
  } catch (err) {
    throw unreachable(endpoint, err);
  }
  if (status === 429) throw new ConnectError(TOO_MANY);
  if (status === 401 || status === 404)
    throw new ConnectError('This Konsulto server cannot connect through the browser yet. Nothing was changed.\nMake a token in the web app under Profile → MCP Tokens, then run: npx -y @konsulto/mcp@latest login');
}

const deviceName = (): string => hostname().replace(/\.(local|lan|home)$/i, '').slice(0, 80) || 'Computer';

async function exchange(endpoint: string, body: { code: string; codeVerifier: string; redirectUri: string }): Promise<Granted> {
  try {
    const { data } = await axios.post<Granted>(`${endpoint}/mcp/connect/token`, body, { timeout: 30_000, maxRedirects: 0 });
    if (typeof data?.token === 'string' && data.token.startsWith('kon_mcp_')) return data;
  } catch (err) {
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;
    if (status === 403) throw new ConnectError(REFUSED.forbidden);
    if (status === 429) throw new ConnectError(TOO_MANY);
    if (status === 401) throw new ConnectError('The approval ran out before it was used. Run the command again.');
    if (!status) throw unreachable(endpoint, err);
  }
  throw new ConnectError('Konsulto did not complete the connection. Run the command again.');
}

// No shell: the address goes as one argument. When nothing opens, it is on the
// screen. The command is often run in a folder of someone else's files, and
// Windows looks for a program there first, so it gets its full path.
export function browserCommand(url: string, platform = process.platform, env = process.env): [string, string[]] {
  if (platform === 'darwin') return ['/usr/bin/open', [url]];
  if (platform === 'win32') return [join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

function openBrowser(url: string): void {
  const [command, args] = browserCommand(url);
  const child = spawn(command, args, { stdio: 'ignore', detached: true, cwd: homedir() });
  child.on('error', () => undefined);
  child.unref();
}

// Names come from a server: nothing in them may steer the terminal.
const plain = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').slice(0, 200) : '');
