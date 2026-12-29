import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";

const root = join(homedir(), "Library", "Application Support", "Clawd");
export const DOT_ALERT_WORKSPACE = join(homedir(), "Desktop", "devspace");
const prefix = "devspace dot-alert bridge";
const event_id = z.uuidv4().refine(id => id === id.toLowerCase());
// Exact tuples: store-specific links are pickup only. Keep Clawd's table in sync.
export const dotAlertProducts = [
  ["best_buy","6601524","https://www.bestbuy.com/product/sony-playstation-5-pro/6601524","both"],
  ["target","93620188","https://www.target.com/p/-/A-93620188","both"],
  ["target","93620188","https://www.target.com/p/playstation-5-pro-console/-/A-93620188","both"],
  ["sony_direct","1000050805","https://direct.playstation.com/en-us/buy-consoles/playstation5-pro-console","shipping"],
  ["sony_direct","1000057525","https://direct.playstation.com/en-us/buy-consoles/certified-refurbished-playstation5-pro-console","shipping"],
  ["gamestop","416188","https://www.gamestop.com/consoles-hardware/playstation-5/consoles/products/sony-playstation-5-pro-console/416188.html","both"],
  ["gamestop","416188","https://www.gamestop.com/consoles-hardware/playstation-5/consoles/products/sony-playstation-5-pro-console-2tb/416188.html","both"],
  ["gamestop","20015604","https://www.gamestop.com/consoles-hardware/playstation-5/consoles/products/sony-playstation-5-pro-console/20015604.html","both"],
  ["micro_center","707655","https://www.microcenter.com/product/707655/sony-playstation-5-pro-console","shipping"],
  ["micro_center","707655","https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=115","pickup"],
  ["micro_center","707655","https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=145","pickup"],
  ["micro_center","707655","https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=105","pickup"],
  ["micro_center","707655","https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=171","pickup"],
  ["costco","1793150","https://www.costco.com/p/-/4000352765","shipping"],
  ["walmart","18235967161","https://www.walmart.com/ip/Sony-PlayStation-5-Pro-Console-PS5-Pro/18235967161","both"],
  ["walmart","18235967161","https://www.walmart.com/ip/18235967161","both"],
] as const;
export const dotAlertSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("test"), event_id }),
  z.strictObject({
    operation: z.enum(["deliver", "validate"]), event_id,
    retailer: z.enum(["best_buy","target","sony_direct","gamestop","micro_center","costco","walmart"]), sku: z.string().max(16),
    price: z.int().min(1).max(200_000),
    fulfillment: z.enum(["shipping", "pickup"]),
    product_url: z.string().max(240),
  }).refine(req => dotAlertProducts.some(([retailer, sku, url, mode]) =>
    req.retailer === retailer && req.sku === sku && req.product_url === url &&
    (mode === "both" || req.fulfillment === mode)), "Unapproved product or fulfillment."),
]);
const response = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal(["sent", "duplicate"]),
    permalink: z.string().regex(/^https:\/\/clawdbot-l963144\.slack\.com\/archives\/C0BKX7KRV18\/p[0-9]{16}$/) }),
  z.strictObject({ status: z.literal(["validated", "seller_unverified", "invalid_request", "event_conflict", "delivery_unknown",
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
