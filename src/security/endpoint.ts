// The API endpoint is where the bearer token is sent on every request, so it
// may only come from places the user controls (env / credentials file) and
// must not be reachable in plain text.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export class EndpointError extends Error {}

// Returns the normalized endpoint (no trailing slash) or throws with a message
// the user can act on. https is required; plain http only for this machine.
export function assertSafeEndpoint(raw: string, source: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new EndpointError(`Invalid Konsulto endpoint from ${source}: "${raw}" is not a URL.`);
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new EndpointError(
      `Refusing Konsulto endpoint from ${source}: "${raw}". The token is sent to this ` +
        'address, so it must use https:// (plain http:// is allowed only for localhost).',
    );
  }
  if (url.username || url.password) {
    throw new EndpointError(`Konsulto endpoint from ${source} must not contain credentials.`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
