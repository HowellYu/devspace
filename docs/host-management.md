# Owner-approved host management

The DevSpace server exposes `host_manage` as an OAuth-protected MCP tool. Open
the exact approved workspace, call `host_manage` with `operation=capabilities`
and its `workspaceId`, then use a returned project identifier and operation.
The tool injects the opened workspace root; Clawd rejects any root that does
not match its protected project policy. Current published ChatGPT app action
lists may omit the newer native tool. In that case use the existing `bash`
action with the exact command prefix `devspace host bridge <JSON>`; DevSpace
parses and dispatches it before starting a sandboxed shell. Example:

```text
devspace host bridge {"operation":"service.inspect","project":"home_assistant","service":"com.homeassistant.wifi-rssi-away-pilot"}
```

The bridge supports allowlisted macOS service install/register/inspect/restart,
authenticated Home Assistant entity/integration inspection and exact service
calls, Docker status/log-level inspection and pinned-image validation, reviewed
deployment check/apply/rollback, and fixed-target GitHub publishing. Call
`capabilities` for the actual policy; a listed `ha.call` still needs an exact
approved service/entity pair. No arbitrary shell, Docker socket, raw logs,
credentials, or Home Assistant account-flow secrets cross this interface.
New project privileges require owner approval in Clawd's protected host policy.

The source is `src/server.ts` and `src/host-management-bridge.ts`. The current
global installed package has a targeted deployment of those additions so
unrelated dirty source changes do not enter production. A future package
reinstall must rebuild and deploy the tracked source after the checkout's
File Provider and dependency issues are resolved. Clawd's
`docs/host_management.md` has the policy, recovery and live acceptance record.
