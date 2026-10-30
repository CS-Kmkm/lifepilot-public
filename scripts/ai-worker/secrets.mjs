import { execFileSync } from "node:child_process";
import { join } from "node:path";

// #182: the worker's secrets (the LifePilot URL, the PC worker token, the Vercel bypass secret) live in one file encrypted
// with Windows DPAPI for the current user (setup.ps1 writes it). They are never in the repository, the environment or a log.

export const workerHome = () => join(process.env.LOCALAPPDATA ?? "", "lifepilot-worker");
export const secretsPath = () => join(workerHome(), "secrets.dat");
export const codexHomePath = () => join(workerHome(), "codex-home");

/** Decrypts the file through PowerShell; the path goes in an environment variable, never in the command text. */
export function readSecrets(path = secretsPath()) {
  const script = "$ErrorActionPreference='Stop';$s=(Get-Content -LiteralPath $env:LIFEPILOT_WORKER_SECRETS -Raw).Trim()|ConvertTo-SecureString;[Console]::Out.Write([Net.NetworkCredential]::new('',$s).Password)";
  const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...process.env, LIFEPILOT_WORKER_SECRETS: path }, windowsHide: true });
  const value = JSON.parse(text);
  if (typeof value?.url !== "string" || typeof value?.token !== "string" || !value.token.startsWith("lpw_")) throw new Error("the secrets file does not hold a LifePilot URL and a PC worker token; run setup.ps1 again");
  return { url: value.url, token: value.token, bypass: typeof value.bypass === "string" && value.bypass ? value.bypass : null };
}
