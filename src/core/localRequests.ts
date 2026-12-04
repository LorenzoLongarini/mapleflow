import type { IncomingMessage } from "node:http";

const loopbackNames = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Extra host names accepted on the local servers, for a tunnel or a reverse proxy the user set up. */
export const allowedHostsEnvVar = "MAPLEFLOW_ALLOWED_HOSTS";

/**
 * Whether a request to a server bound to this computer comes from this
 * computer. The editor's servers can import, read and write files, so a web
 * page open in the user's browser must not be able to call them.
 *
 * A page has two ways in. It can fetch http://127.0.0.1 directly, and then the
 * browser states the page's own address in Origin. Or its host name can be
 * re-pointed at 127.0.0.1 (DNS rebinding), and then Host carries that name.
 * Local clients - the editor window, Claude Code, Codex - address the server
 * by a loopback name and send either no Origin or a loopback one.
 */
export function isLocalRequest(req: IncomingMessage, boundHost: string): boolean {
  // Bound to another interface on purpose: the user is serving their network.
  if (!loopbackNames.has(boundHost)) return true;
  const allowed = new Set([...loopbackNames, ...extraHosts()]);
  const host = hostName(`http://${req.headers.host ?? ""}`);
  if (!host || !allowed.has(host)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const originHost = hostName(origin);
  return originHost !== undefined && allowed.has(originHost);
}

function extraHosts(): string[] {
  return (process.env[allowedHostsEnvVar] ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

function hostName(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}
