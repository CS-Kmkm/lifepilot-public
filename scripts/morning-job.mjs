const target = process.env.LIFEPILOT_URL ?? "http://127.0.0.1:3000";
const secret = process.env.LIFEPILOT_JOB_SECRET;
if (!secret) throw new Error("LIFEPILOT_JOB_SECRET must be configured.");
const response = await fetch(new URL("/api/jobs/morning", target), { method: "POST", headers: { authorization: `Bearer ${secret}` } });
const result = await response.json();
if (!response.ok) throw new Error(`${response.status}: ${result.code}`);
console.log(JSON.stringify({ mode: result.mode, state: result.delivery?.state ?? "not_due", counts: result.delivery?.counts ?? null }));
