import pg from "pg";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Every query parameter pg-connection-string turns into TLS options (or that libpq treats as such) is ignored for remote hosts.
const TLS_PARAMS = ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslcrl", "sslcrldir", "sslpassword", "sslnegotiation", "sslcompression", "sslsni", "ssl_min_protocol_version", "ssl_max_protocol_version", "requiressl", "uselibpqcompat"];
// pg copies every query parameter into its config, so remote URLs may carry nothing beyond these.
const REMOTE_PARAMS = new Set(["application_name"]);
/**
 * Local hosts are decided from the URL hostname alone and keep their URL as given. Any other host always gets verified TLS:
 * TLS parameters are stripped so pg cannot override the explicit ssl option, and LIFEPILOT_DATABASE_CA (PEM) pins the CA.
 * Error messages name parameters only; the URL holds the password.
 */
export function postgresPoolConfig(connectionString: string, env: Record<string, string | undefined> = process.env): pg.PoolConfig {
  const max = Number(env.LIFEPILOT_DB_POOL_MAX || 2);
  if (!Number.isInteger(max) || max < 1 || max > 20) throw new Error("LIFEPILOT_DB_POOL_MAX must be an integer from 1 to 20.");
  const base = {max, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000};
  let url: URL;
  try {url = new URL(connectionString);} catch {throw new Error("DATABASE_URL must be a postgres:// URL.");}
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || !url.hostname) throw new Error("DATABASE_URL must be a postgres:// URL with a host name.");
  // pg lets these parameters replace the URL authority (and the last duplicate wins), so they could slip past the local check.
  const hostParams = ["host", "hostaddr", "port"].filter(name => url.searchParams.has(name));
  if (hostParams.length) throw new Error(`DATABASE_URL must not set ${hostParams.join(", ")} as query parameters.`);
  if (LOCAL_HOSTS.has(url.hostname)) return {...base, connectionString};
  for (const name of TLS_PARAMS) url.searchParams.delete(name);
  const unsupported = [...new Set(url.searchParams.keys())].filter(name => !REMOTE_PARAMS.has(name));
  if (unsupported.length) throw new Error(`DATABASE_URL has unsupported parameters for a remote host: ${unsupported.join(", ")}.`);
  // Dashboards often store a PEM on one line with literal "\n" separators.
  const ca = env.LIFEPILOT_DATABASE_CA?.replace(/\\n/g, "\n").trim();
  return {...base, connectionString: url.toString(), ssl: {rejectUnauthorized: true, ...(ca ? {ca} : {})}};
}
