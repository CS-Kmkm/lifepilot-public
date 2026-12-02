import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSameOrigin } from "@/platform/auth/session";

const post = (url: string, origin: string) => new Request(url, { method: "POST", headers: { host: new URL(url).host, origin } });
const code = (request: Request) => { try { assertSameOrigin(request); return "ok"; } catch (error) { return (error as { code?: string }).code; } };

describe("same-origin check", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("treats an empty configured origin as unset, so a local request from its own origin passes", () => {
    vi.stubEnv("LIFEPILOT_APP_ORIGIN", "");
    expect(code(post("http://127.0.0.1:3000/api/lp2/commands", "http://127.0.0.1:3000"))).toBe("ok");
    expect(code(post("http://127.0.0.1:3000/api/lp2/commands", "http://evil.example"))).toBe("ORIGIN_REJECTED");
    expect(code(post("http://lifepilot.example/api/lp2/commands", "http://lifepilot.example"))).toBe("SETUP_REQUIRED");
  });

  it("requires the configured origin when one is set", () => {
    vi.stubEnv("LIFEPILOT_APP_ORIGIN", "https://lifepilot.example");
    expect(code(post("http://127.0.0.1:3000/api/lp2/commands", "https://lifepilot.example"))).toBe("ok");
    expect(code(post("http://127.0.0.1:3000/api/lp2/commands", "http://127.0.0.1:3000"))).toBe("ORIGIN_REJECTED");
  });
});
