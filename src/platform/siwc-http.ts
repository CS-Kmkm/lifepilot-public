import { cookies } from "next/headers";
import { SESSION_COOKIE } from "./auth/session";
import { siwcBinding, siwcConfig, readSiwcSession, siwcUnavailable, SIWC_COOKIE } from "./siwc";
import type { StateStore } from "../contracts/ports";

export async function currentSiwc() {
  const config = siwcConfig(); const jar = await cookies();
  const appSession = jar.get(SESSION_COOKIE)?.value;
  if (!config || !appSession) return null;
  return readSiwcSession(jar.get(SIWC_COOKIE)?.value, siwcBinding(appSession), config);
}
export async function requireSiwc(connectionId: unknown, model: unknown) {
  const session = await currentSiwc(), config = siwcConfig();
  if (!session || !config || session.connection_id !== connectionId || config.model !== model || session.expires_at <= Date.now() + 120_000) throw siwcUnavailable();
  return session;
}
/** Changes authentication without storing any provider credential in application state. */
export async function invalidateSiwcConsent(store: StateStore, owner: string) {
  await store.transact(owner, state => {
    const assistant = state.assistant;
    if (!assistant?.consent || assistant.consent.provider !== "chatgpt") return;
    assistant.consent.granted = false; assistant.consent.version++;
    for (const m of assistant.messages) if (m.provider === "chatgpt" && ["queued", "processing", "ready"].includes(m.status)) { m.status = "rejected"; m.version++; }
    state.revision++;
  });
}
