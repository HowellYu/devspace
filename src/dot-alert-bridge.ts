import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";

const root = join(homedir(), "Library", "Application Support", "Clawd");
export const DOT_ALERT_WORKSPACE = join(homedir(), "Desktop", "devspace");
const prefix = "devspace dot-alert bridge";
const event_id = z.uuidv4().refine(id => id === id.toLowerCase());
export const dotAlertSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("test"), event_id }),
  z.strictObject({
    operation: z.literal("deliver"), event_id,
    retailer: z.literal("best_buy"), sku: z.literal("6601524"),
    price: z.int().min(1).max(200_000),
    fulfillment: z.enum(["shipping", "pickup"]),
    product_url: z.literal("https://www.bestbuy.com/product/sony-playstation-5-pro/6601524"),
  }),
]);
const response = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal(["sent", "duplicate"]),
    permalink: z.string().regex(/^https:\/\/clawdbot-l963144\.slack\.com\/archives\/C0BKX7KRV18\/p[0-9]{16}$/) }),
  z.strictObject({ status: z.literal(["invalid_request", "event_conflict", "delivery_unknown",
    "destination_unavailable", "bot_unavailable", "bridge_unavailable", "rate_limited"]) }),
]);

export function parseDotAlertCommand(command: string) {
  const text = command.trim();
  if (text !== prefix && !text.startsWith(prefix + " ")) return null;
  try {
    if (text.length > 1024) throw new Error();
    return dotAlertSchema.parse(JSON.parse(text.slice(prefix.length)));
  } catch {
    throw new Error("Invalid Dot alert request.");
  }
}

export function deliverDotAlert(input: z.infer<typeof dotAlertSchema>) {
  return new Promise<z.infer<typeof response>>(resolve => {
    const child = execFile(join(root, ".venv", "bin", "python"), ["-E", "-s", "-m", "clawd.dot_alert"], {
      cwd: root, timeout: 30_000, maxBuffer: 4096, encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: homedir() },
    }, (error, stdout) => {
      try {
        if (error) throw error;
        resolve(response.parse(JSON.parse(stdout)));
      } catch {
        resolve({ status: "bridge_unavailable" });
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input));
  });
}
