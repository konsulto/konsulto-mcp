// Node.js keeps its own list of trusted certificates. A company network or a
// local proxy that signs its own is trusted by the browser and not by Node, and
// that must not read as "no connection".
const CODES = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']);
const UNKNOWN_SIGNER = /SELF_SIGNED|ISSUER|LEAF|UNTRUSTED/;

/** What to tell the user when the failure is the server's certificate; otherwise undefined. */
export function certificateProblem(err: unknown, endpoint: string): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !CODES.has(code)) return undefined;
  const how = UNKNOWN_SIGNER.test(code)
    ? ' If your network or a local proxy signs its own certificates, set NODE_EXTRA_CA_CERTS to the path of its root certificate, also for the AI tool that runs this server.'
    : '';
  return `The certificate of ${endpoint} was not accepted (${code}).${how}`;
}
