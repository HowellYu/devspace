import assert from "node:assert/strict";
import { parseDotAlertCommand } from "./dot-alert-bridge.js";

const request = { operation: "test", event_id: "32b91bb7-b26b-43e7-ae28-863835df60fb" };
const prefix = "devspace dot-alert bridge ";
assert.deepEqual(parseDotAlertCommand(prefix + JSON.stringify(request)), request);
assert.equal(parseDotAlertCommand("pwd"), null);
for (const invalid of [
  { ...request, text: "arbitrary message" }, { ...request, channel: "other" },
  { ...request, operation: "status" }, { ...request, event_id: "not-an-id" },
]) assert.throws(() => parseDotAlertCommand(prefix + JSON.stringify(invalid)), /Invalid Dot alert/);
assert.throws(() => parseDotAlertCommand(prefix + JSON.stringify(request) + "; pwd"), /Invalid Dot alert/);
