/**
 * Cursor command hook. Configure it in ~/.cursor/hooks.json; see deploy/hooks.json.
 * It intentionally fails closed when the local approval broker is unavailable.
 */
import process from "node:process";

const brokerUrl = process.env.APPROVAL_BROKER_URL ?? "http://127.0.0.1:8787/approve";

async function main(): Promise<void> {
  const input = await readStdin();
  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    write({ permission: "deny", user_message: "Approval hook received invalid input." });
    return;
  }
  try {
    const response = await fetch(brokerUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Number(process.env.APPROVAL_HOOK_TIMEOUT_MS ?? 3_700_000)),
    });
    if (!response.ok) throw new Error(`Broker returned ${response.status}`);
    const decision: unknown = await response.json();
    if (!decision || typeof decision !== "object" || !["allow", "deny"].includes((decision as { permission?: string }).permission ?? "")) {
      throw new Error("Invalid broker decision");
    }
    write(decision);
  } catch {
    write({ permission: "deny", user_message: "Command denied: approval broker is unavailable." });
  }
}

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function readStdin(): Promise<string> {
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  return input;
}

void main();
