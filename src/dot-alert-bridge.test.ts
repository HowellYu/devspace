import assert from "node:assert/strict";
import { dotAlertProducts, parseDotAlertCommand } from "./dot-alert-bridge.js";

const request = { operation: "test", event_id: "32b91bb7-b26b-43e7-ae28-863835df60fb" };
const prefix = "devspace dot-alert bridge ";
assert.deepEqual(parseDotAlertCommand(prefix + JSON.stringify(request)), request);
assert.equal(parseDotAlertCommand("pwd"), null);
for (const invalid of [
  { ...request, text: "arbitrary message" }, { ...request, channel: "other" },
  { ...request, operation: "status" }, { ...request, event_id: "not-an-id" },
]) assert.throws(() => parseDotAlertCommand(prefix + JSON.stringify(invalid)), /Invalid Dot alert/);
assert.throws(() => parseDotAlertCommand(prefix + JSON.stringify(request) + "; pwd"), /Invalid Dot alert/);

assert.equal(dotAlertProducts.length, 16);
for (const [retailer, sku, product_url, mode] of dotAlertProducts) {
  for (const fulfillment of mode === "both" ? ["shipping", "pickup"] : [mode]) {
    const offer = { ...request, operation: "deliver", retailer, sku, product_url, fulfillment, price: 89999 };
    const call = (value: unknown) => parseDotAlertCommand(prefix + JSON.stringify(value));
    assert.deepEqual(call(offer), offer);
    const check = { ...offer, operation: "validate" };
    assert.deepEqual(call(check), check);
    for (const bad of [{ sku: "0" }, { retailer: "amazon" }, { seller: "Marketplace" },
      { product_url: product_url.replace("https:", "http:") }, { product_url: product_url + "#fragment" }]) {
      assert.throws(() => call({ ...offer, ...bad }), /Invalid Dot alert/);
    }
    if (mode !== "both") assert.throws(() => call({ ...offer, fulfillment: mode === "pickup" ? "shipping" : "pickup" }), /Invalid Dot alert/);
  }
}
