# Dot → Housekeeper personal Slack push

Open the exact `~/Desktop/devspace` checkout with DevSpace2 and reuse its workspace ID. Use the authenticated published `bash` tool with `workingDirectory: "."`, `timeout: 40`, and one of these exact command forms. DevSpace intercepts the prefix before invoking any shell.

```text
devspace dot-alert bridge {"operation":"test","event_id":"b598891a-f9a2-4597-a4a5-a87a02bd3483"}
devspace dot-alert bridge {"operation":"deliver","event_id":"4a008683-96e6-4f48-8948-7d859bcf63e2","retailer":"best_buy","sku":"6601524","price":89999,"fulfillment":"shipping","product_url":"https://www.bestbuy.com/product/sony-playstation-5-pro/6601524"}
```

The delivery example is a schema example, not a verified live offer. Dot must verify condition, price and fulfillment on the exact public product page before sending. `price` is integer USD cents (1–200000). Fulfillment is exactly `shipping` or `pickup` as allowed below. No other retailer, URL, channel, text, or field is accepted. Supply a fresh lowercase UUIDv4 per distinct event and reuse it on retries. Only send a synthetic test when explicitly requested.

Use `"operation":"validate"` with the **same exact payload fields** as `deliver` for a no-send check through both validators. It returns `{"status":"validated"}` without resolving credentials, touching the ledger, fetching offers, or posting to Slack. It does not establish stock, price, seller, or push delivery.

| `retailer` | `sku` | `fulfillment` | Exact `product_url` |
|---|---|---|---|
| `best_buy` | `6601524` | shipping / pickup | [Best Buy](https://www.bestbuy.com/product/sony-playstation-5-pro/6601524) |
| `target` | `93620188` | shipping / pickup | [Target](https://www.target.com/p/-/A-93620188) |
| `target` | `93620188` | shipping / pickup | [Target](https://www.target.com/p/playstation-5-pro-console/-/A-93620188) |
| `sony_direct` | `1000050805` | shipping | [Sony Direct (new)](https://direct.playstation.com/en-us/buy-consoles/playstation5-pro-console) |
| `sony_direct` | `1000057525` | shipping | [Sony Direct (certified refurbished)](https://direct.playstation.com/en-us/buy-consoles/certified-refurbished-playstation5-pro-console) |
| `gamestop` | `416188` | shipping / pickup | [GameStop (new)](https://www.gamestop.com/consoles-hardware/playstation-5/consoles/products/sony-playstation-5-pro-console/416188.html) |
| `gamestop` | `416188` | shipping / pickup | [GameStop (new)](https://www.gamestop.com/consoles-hardware/playstation-5/consoles/products/sony-playstation-5-pro-console-2tb/416188.html) |
| `gamestop` | `20015604` | shipping / pickup | [GameStop (new)](https://www.gamestop.com/consoles-hardware/playstation-5/consoles/products/sony-playstation-5-pro-console/20015604.html) |
| `micro_center` | `707655` | shipping | [Micro Center](https://www.microcenter.com/product/707655/sony-playstation-5-pro-console) |
| `micro_center` | `707655` | pickup | [Micro Center (Brooklyn)](https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=115) |
| `micro_center` | `707655` | pickup | [Micro Center (Flushing)](https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=145) |
| `micro_center` | `707655` | pickup | [Micro Center (Yonkers)](https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=105) |
| `micro_center` | `707655` | pickup | [Micro Center (Westbury)](https://www.microcenter.com/product/707655/sony-playstation-5-pro-console?storeid=171) |
| `costco` | `1793150` | shipping | [Costco (two-controller bundle)](https://www.costco.com/p/-/4000352765) |
| `walmart` | `18235967161` | shipping / pickup | [Walmart](https://www.walmart.com/ip/Sony-PlayStation-5-Pro-Console-PS5-Pro/18235967161) |
| `walmart` | `18235967161` | shipping / pickup | [Walmart](https://www.walmart.com/ip/18235967161) |

GameStop requires the New offer, not other condition tabs. Costco's URL product ID is 4000352765; send the warehouse item number 1793150 as the SKU. Micro Center's base URL is shipping only; only the four listed store IDs are accepted for pickup. The Walmart listing can switch sellers: Clawd requires the active product's seller ID/name to identify Walmart and the page price to match the request, otherwise it returns `seller_unverified` without posting. This can also happen when Walmart blocks the public request or changes the page format. Amazon is not allowlisted: the candidate ASIN B0DGY63Z2H did not establish a first-party offer.

Native MCP server tool: `dot_ps5_alert` with input `{"workspaceId":"<from open_workspace>","request":{...}}`, where `request` is the same strict object as above. The current published app does not expose the native action; the fixed compatibility command above is the verified Dot interface. No app or OAuth republish is needed to use that command.

The Clawd helper `clawd.dot_alert` reads only its bot credential from the existing Keychain entry and requires the configured alert channel ID to match the fixed personal channel allowlist. It never starts Slack's event consumer, an agent, or an Arthur task. The existing Clawd intake rejects bot posts. The helper returns only a status and, when known, the canonical Slack message permalink.

- `sent` and `duplicate` return the same permalink for the same event. `event_conflict` refuses a changed payload under an already reserved event ID.
- `rate_limited`: Slack explicitly declined the request. Up to three attempts respect short Retry-After values; callers can retry later with the same event ID.
- `delivery_unknown`: do not generate a replacement event ID to retry. Reconcile in Slack first; the durable reservation prevents duplicate posts after an ambiguous failure.
- `bot_unavailable`, `destination_unavailable`, `bridge_unavailable`, and `invalid_request` are sanitized. No Slack error body is returned.

## Deployment and rollback

Install Clawd's single helper into the active Clawd runtime (under Application Support, not the Desktop checkout). For catalog-only changes replace DevSpace's bridge module, not its dispatcher. Restart only `dev.devspace.agent`; Clawd and infrastructure monitors do not need a restart. Validate catalog changes with `validate` and malformed variants.

To roll back this live installation, restore the pre-Dot `server.js` from `~/.devspace/dot-alert-rollback-20261229/server.js` if no newer runtime edits exist (otherwise reverse only the Dot registration/dispatch), restart `dev.devspace.agent`, and verify `http://127.0.0.1:7677/healthz`. The unreferenced helper can be left inert. Keep the SQLite ledger so re-enabling does not replay old alerts.

Baseline acceptance: the published connector posted one synthetic message through the bot and returned the identical permalink on replay. The owner confirmed iPhone lock-screen push. For this catalog update, use only `validate`; no more synthetic posts are needed.

Catalog rollback: restore the prior `dot_alert.py` and `dot-alert-bridge.js` from the owner-only backup under `~/.devspace/dot-alert-catalog-rollback`, then restart only DevSpace and verify health. Leave the existing ledger unchanged.

Catalog deployment check: the published connector passed 24 no-send acceptance cases and 26 rejections. The Clawd daemon did not restart and the event ledger row count did not change. Walmart's public request from this host returned HTTP 307 to `/blocked`; delivery therefore fails closed with `seller_unverified` until that route can confirm a first-party offer. The exact Walmart request shape is still accepted by `validate`.
