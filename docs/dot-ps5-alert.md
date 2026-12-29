# Dot → Housekeeper personal Slack push

Open the exact `~/Desktop/devspace` checkout with DevSpace2 and reuse its workspace ID. Use the authenticated published `bash` tool with `workingDirectory: "."`, `timeout: 40`, and one of these exact command forms. DevSpace intercepts the prefix before invoking any shell.

```text
devspace dot-alert bridge {"operation":"test","event_id":"b598891a-f9a2-4597-a4a5-a87a02bd3483"}
devspace dot-alert bridge {"operation":"deliver","event_id":"4a008683-96e6-4f48-8948-7d859bcf63e2","retailer":"best_buy","sku":"6601524","price":89999,"fulfillment":"shipping","product_url":"https://www.bestbuy.com/product/sony-playstation-5-pro/6601524"}
```

The delivery example is a schema example, not a verified live offer. Dot must verify price and fulfillment on the exact public product page before sending. The bridge validates the retailer/SKU/URL, but does not independently check stock or price. `price` is integer USD cents (1–200000). Fulfillment is exactly `shipping` or `pickup`. No other retailer, URL, channel, text, or field is accepted. Supply a fresh lowercase UUIDv4 per distinct event and reuse it on retries. Only send a synthetic test when explicitly requested.

Native MCP server tool: `dot_ps5_alert` with input `{"workspaceId":"<from open_workspace>","request":{...}}`, where `request` is the same strict object as above. The current published app does not expose the native action; the fixed compatibility command above is the verified Dot interface. No app or OAuth republish is needed to use that command.

The Clawd helper `clawd.dot_alert` reads only its bot credential from the existing Keychain entry and requires the configured alert channel ID to match the fixed personal channel allowlist. It never starts Slack's event consumer, an agent, or an Arthur task. The existing Clawd intake rejects bot posts. The helper returns only a status and, when known, the canonical Slack message permalink.

- `sent` and `duplicate` return the same permalink for the same event. `event_conflict` refuses a changed payload under an already reserved event ID.
- `rate_limited`: Slack explicitly declined the request. Up to three attempts respect short Retry-After values; callers can retry later with the same event ID.
- `delivery_unknown`: do not generate a replacement event ID to retry. Reconcile in Slack first; the durable reservation prevents duplicate posts after an ambiguous failure.
- `bot_unavailable`, `destination_unavailable`, `bridge_unavailable`, and `invalid_request` are sanitized. No Slack error body is returned.

## Deployment and rollback

Install Clawd's single helper into the active Clawd runtime (under Application Support, not the Desktop checkout). Deploy only DevSpace's bridge module and MCP dispatcher registration to the installed DevSpace runtime. Restart only `dev.devspace.agent`; Clawd and infrastructure monitors do not need a restart. Validate the published route with an invalid request and a single owner-requested test. Replaying that UUID should return `duplicate`, not send again. A Slack permalink proves message acceptance, not iPhone push.

To roll back this live installation, restore the pre-Dot `server.js` from `~/.devspace/dot-alert-rollback-20261229/server.js` if no newer runtime edits exist (otherwise reverse only the Dot registration/dispatch), restart `dev.devspace.agent`, and verify `http://127.0.0.1:7677/healthz`. The unreferenced helper can be left inert. Keep the SQLite ledger so re-enabling does not replay old alerts.

Acceptance (2026-12-29): the actual published connector rejected extra fields and out-of-scope working directories, posted one synthetic message through the bot, and returned the identical permalink as a duplicate on replay. iPhone push is pending owner confirmation. Clawd remained running without restart.
