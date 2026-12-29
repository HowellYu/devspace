import { randomUUID } from "node:crypto";
import { deliverDotAlert, dotAlertSchema, DOT_ALERT_WORKSPACE, parseDotAlertCommand } from "./dot-alert-bridge.js";
import { readFileSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch } from "./apply-patch.js";
import {
  isArtifactDownloadSupportedPlatform,
  registerArtifactTools,
} from "./artifact-tools.js";
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
import {
  createOpenAIIncomingArtifactAdapter,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
import {
  logEvent,
  requestIp,
  requestPath,
  commandPreview,
  sessionIdPrefix,
} from "./logger.js";
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "./pi-tools.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import {
  McpSessionRegistry,
  type McpSessionCloseResult,
} from "./mcp-sessions.js";
import { prefersStatelessMcpTransport } from "./mcp-transport-policy.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import {
  createRednoteBridgeRunner,
  invokeRednoteBridge,
  rednoteReadArgs,
} from "./rednote-bridge.js";
import { invokeHostManagement, type HostManagementRequest } from "./host-management-bridge.js";
import {
  createProjectMemoryManager,
  type ProjectMemoryManager,
} from "./project-memory.js";
import { createPathGrantStore } from "./path-grants.js";
import { openAiConversationScopeId } from "./request-meta.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { formatPathForPrompt } from "./skills.js";
import { ensureDevspaceDefaultSkills } from "./user-config.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import { summarizeLocalAgentProfile } from "./local-agent-profiles.js";
import {
  formatLocalAgentProviderAvailabilitySummary,
  getLocalAgentProviderAvailabilitySnapshot,
  type LocalAgentProviderAvailability,
} from "./local-agent-availability.js";
import {
  createLocalAgentStore,
  type LocalAgentRecord,
} from "./local-agent-store.js";
import {
  createLocalAgentOrchestrator,
  type LocalAgentOrchestrator,
} from "./local-agent-orchestrator.js";
import { startTailscaleFunnelWatchdog } from "./tailscale-funnel.js";

type Transport = StreamableHTTPServerTransport;
// MCP clients can reconnect without closing the previous transport. Bound stale
// session retention so abandoned MCP servers do not accumulate for the life of the process.
const MCP_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const MCP_SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;
const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";
const WORKSPACE_APP_MANIFEST_ENTRY = "workspace-app.html";
const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const EDIT_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const SHELL_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

interface RunningServer {
  app: ReturnType<typeof createMcpExpressApp>;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderAvailability[];
  close(): Promise<void>;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface WorkspaceAppManifestEntry {
  file: string;
  css?: string[];
  isEntry?: boolean;
}

type WorkspaceAppManifest = Record<string, WorkspaceAppManifestEntry>;

interface DiffStats {
  additions: number;
  removals: number;
}

type ToolWidgetKind =
  | "workspace"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "directory"
  | "shell"
  | "show_changes";

interface ToolDefinitionMeta extends Record<string, unknown> {
  ui: {
    resourceUri: string;
    visibility: ["model"];
  };
}

type EmptyToolDefinitionMeta = Record<string, unknown> & {
  "ui/resourceUri"?: string;
};

interface ToolWidgetDescriptorMeta {
  _meta: ToolDefinitionMeta | EmptyToolDefinitionMeta;
}

function shouldAttachWidget(mode: WidgetMode, kind: ToolWidgetKind): boolean {
  switch (mode) {
    case "off":
      return false;
    case "changes":
      return kind === "workspace" || kind === "show_changes";
    case "full":
      return true;
  }
}

function toolWidgetDescriptorMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
): ToolWidgetDescriptorMeta {
  if (!shouldAttachWidget(config.widgets, kind)) return { _meta: {} };

  return {
    _meta: {
      ui: {
        resourceUri: WORKSPACE_APP_URI,
        visibility: ["model"],
      },
    },
  };
}

const toolNames = {
  openWorkspace: "open_workspace",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "grep",
  glob: "glob",
  ls: "ls",
  shell: "bash",
  readProjectMemory: "read_project_memory",
  writeProjectMemory: "write_project_memory",
  listProjectMemory: "list_project_memory",
  startWorker: "start_worker",
  waitWorker: "wait_worker",
  inspectWorker: "inspect_worker",
  continueWorker: "continue_worker",
  stopWorker: "stop_worker",
  rednoteStatus: "rednote_status",
  rednoteRead: "rednote_read",
  hostManage: "host_manage",
} as const;

interface ToolLogFields {
  tool: string;
  workspaceId?: string;
  path?: string;
  workingDirectory?: string;
  command?: string;
  commandLength?: number;
  success: boolean;
  durationMs: number;
  error?: string;
}

function serverInstructions(config: ServerConfig): string {
  const roots = `Permitted project roots are: ${config.allowedRoots.join(", ")}. When the user names one of these projects, call ${toolNames.openWorkspace} with its exact path first; do not try to enumerate a parent directory.`;
  const maintenance = ` For explicit DevSpace recovery work, open the DevSpace project first; you may inspect or restart only its LaunchAgent with launchctl print or launchctl kickstart -k gui/$(id -u)/dev.devspace.agent. For approved macOS service, Home Assistant, Docker, deployment, or GitHub work, open the exact project and call host_manage with operation=capabilities. If this published app omits host_manage, use bash with the exact devspace host bridge <JSON> command; DevSpace intercepts it before spawning a shell. Supply only approved identifiers, never credentials or arbitrary host commands.`;
  const artifactInstruction = config.artifactsEnabled && isArtifactDownloadSupportedPlatform()
    ? " When the user supplies or generates a file that is not present on the DevSpace host, use download_artifact with its native file value, the existing workspace ID, and a suitable relative destination path chosen from the user's request and project structure. The tool refuses to overwrite an existing destination and returns the normalized workspace-relative path. Use normal workspace tools when explicit inspection, replacement, movement, renaming, or deletion is needed. Do not recreate binary files with write/edit calls or place signed URLs, native file objects, base64 content, or invented host paths in shell commands or logs."
    : "";
  const showChangesInstruction =
    " If the turn successfully modifies files by creating, editing, overwriting, deleting, moving, or applying patches, call show_changes exactly once for that workspace after the final related file change and before your final response so the user can inspect the aggregate diff for that turn. Do not call it after every individual file change; do not skip it because individual file-change tools already returned diffs.";

  if (config.toolMode === "codex") {
    return `Use DevSpace as a local coding workspace. ${roots}${maintenance} Call ${toolNames.openWorkspace} once per project folder or worktree and reuse its workspaceId. Open it again when the workspaceId is invalid, the project changes, checkout/worktree mode changes, or another isolated worktree is needed. Use ${toolNames.read} for direct file reads, apply_patch for all file modifications, exec_command for inspection, tests, builds, and other commands, and write_stdin to poll or interact with running processes. Use ${toolNames.listProjectMemory}, ${toolNames.readProjectMemory}, and ${toolNames.writeProjectMemory} to access durable project memory across sessions; memory is stored inside the workspace at .devspace/memory/ and is only for durable project facts, decisions, and checkpoints. Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.${artifactInstruction}${showChangesInstruction}`;
  }

  const inspection = config.toolMode !== "full"
    ? `In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use ${toolNames.shell} with command-line tools such as grep, rg, find, ls, and tree for search and directory inspection. `
    : `Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. `;

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches a skill, use ${toolNames.read} to read that skill's path before proceeding. Skill paths may be outside the workspace, but ${toolNames.read} only permits advertised SKILL.md files and files under already-loaded skill directories. `
    : "";

  const agentsMd = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in availableAgentsFiles, use ${toolNames.read} to inspect that instruction file and follow it. `;

  const workers = config.subagents
    ? `For subagent delegation, prefer the native MCP tools start_worker, wait_worker, inspect_worker, continue_worker, and stop_worker. If this published host action list omits those worker tools but still exposes ${toolNames.shell}, use the sandbox-safe \`devspace agents bridge <JSON>\` compatibility command through ${toolNames.shell}; do not run the ordinary local devspace agents CLI inside the workspace shell. `
    : "";

  const memory = `Project memory is durable across sessions for the same canonical project root and is shared with other workspace-aware agents. open_workspace automatically returns a bounded memoryBootstrap plus a content-derived memoryRevision. Treat that bootstrap as the current handoff. Use ${toolNames.listProjectMemory} and ${toolNames.readProjectMemory} only when more detail is needed. Keep memory synchronized automatically at meaningful milestones with ${toolNames.writeProjectMemory}: update progress.md and next-steps.md when implementation state changes, context.md only for stable facts, and decisions.md only for durable decisions. Do not write memory for trivial reads, do not store secrets or chain-of-thought, and overwrite stale compact state rather than appending transcripts.`;

  return `Use DevSpace as a local coding workspace. ${roots}${maintenance} Call ${toolNames.openWorkspace} once per project folder or worktree to obtain a workspaceId. Reuse that same workspaceId for all later file, search, edit, write, show-changes, shell, memory, and worker tools in that folder; do not call ${toolNames.openWorkspace} again unless switching to a different project folder, changing checkout/worktree mode, the workspaceId is rejected as unknown, or a new isolated worktree is requested. ${agentsMd}${skills}${workers}${memory} ${inspection}Prefer ${toolNames.edit} for targeted modifications, ${toolNames.write} only for new files or complete rewrites, and ${toolNames.shell} for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not create or modify files with ${toolNames.shell}; avoid shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or any command whose purpose is to write project files.${artifactInstruction}${showChangesInstruction}`;
}

function formatVisibleAgent(agent: {
  name: string;
  provider: string;
  model?: string;
  thinking?: string;
  providerAvailable?: boolean;
  providerUnavailableReason?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const thinking = agent.thinking ? `, thinking ${agent.thinking}` : "";
  const availability = agent.providerAvailable === false
    ? `, unavailable: ${agent.providerUnavailableReason ?? "provider unavailable"}`
    : "";
  return `${agent.name} (${agent.provider}${model}${thinking}${availability})`;
}

function formatUnavailableAgentProvider(provider: LocalAgentProviderAvailability): string {
  return `${provider.name} (${provider.reason ?? "unavailable"})`;
}

function resultOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    ...extra,
  };
}

const workspaceSkillOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
});

const workspaceAgentsFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const workspaceLocalAgentOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  providerAvailable: z.boolean().optional(),
  providerUnavailableReason: z.string().optional(),
});

const workerStatusSchema = z.enum(["starting", "running", "idle", "error", "stopped", "timed_out"]);

const changedFileOutputSchema = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  type: z.string(),
  additions: z.number(),
  removals: z.number(),
});

const checkpointSummaryOutputSchema = z.object({
  files: z.number(),
  additions: z.number(),
  removals: z.number(),
});

const workerBaseOutputSchema = z.object({
  result: z.string(),
  workerId: z.string(),
  status: workerStatusSchema,
  provider: z.string(),
  profile: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  executionTimeoutSeconds: z.number().int().optional(),
});

const startWorkerOutputSchema = workerBaseOutputSchema.extend({
  chosenProvider: z.string(),
  chosenProfile: z.string(),
  fallbackUsed: z.boolean(),
});

const waitWorkerOutputSchema = workerBaseOutputSchema.extend({
  latestResponse: z.string().optional(),
  error: z.string().optional(),
  timedOut: z.boolean(),
});

const inspectWorkerOutputSchema = workerBaseOutputSchema.extend({
  latestResponse: z.string().optional(),
  error: z.string().optional(),
  providerSessionId: z.string().optional(),
  elapsedSeconds: z.number().int().nonnegative().optional(),
  remainingExecutionSeconds: z.number().int().nonnegative().optional(),
  changedFiles: z.array(changedFileOutputSchema),
  checkpointSummary: checkpointSummaryOutputSchema.optional(),
  patchPreview: z.string().optional(),
  patchPreviewTruncated: z.boolean().optional(),
});

const stopWorkerOutputSchema = z.object({
  result: z.string(),
  workerId: z.string(),
  status: workerStatusSchema,
});

const shellWorkerBridgeRequestSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("start"),
    target: z.string().min(1),
    prompt: z.string().min(1),
    model: z.string().optional(),
    thinking: z.string().optional(),
    fallback: z.boolean().optional(),
    executionTimeoutSeconds: z.number().int().min(1).max(7200).optional(),
  }),
  z.object({
    op: z.literal("wait"),
    workerId: z.string().min(1),
    timeoutSeconds: z.number().int().min(1).max(3600).optional(),
  }),
  z.object({
    op: z.literal("inspect"),
    workerId: z.string().min(1),
  }),
  z.object({
    op: z.literal("continue"),
    workerId: z.string().min(1),
    prompt: z.string().min(1),
    model: z.string().optional(),
    thinking: z.string().optional(),
    executionTimeoutSeconds: z.number().int().min(1).max(7200).optional(),
  }),
  z.object({
    op: z.literal("stop"),
    workerId: z.string().min(1),
  }),
]);

type ShellWorkerBridgeRequest = z.infer<typeof shellWorkerBridgeRequestSchema>;

const workspaceLocalAgentProviderOutputSchema = z.object({
  name: z.string(),
  available: z.boolean(),
  reason: z.string().optional(),
});

const workspaceAvailableAgentsFileOutputSchema = z.object({
  path: z.string(),
});

const reviewFileOutputSchema = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  type: z.enum(["change", "rename-pure", "rename-changed", "new", "deleted"]),
  additions: z.number(),
  removals: z.number(),
});

const reviewSummaryOutputSchema = z.object({
  files: z.number(),
  additions: z.number(),
  removals: z.number(),
});

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function requestLogFields(req: Request, config: ServerConfig): Record<string, unknown> {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: req.header("referer"),
    contentLength: req.header("content-length"),
  };
}

function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  if (!config.logging.toolCalls) return;

  const { command, ...safeFields } = fields;
  logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
    commandPreview: config.logging.shellCommands && command ? commandPreview(command) : undefined,
  });
}

function contentText(content: ToolContent[]): string {
  return content
    .filter(
      (item): item is { type: "text"; text: string } => item.type === "text",
    )
    .map((item) => item.text)
    .join("\n");
}

function toolErrorPreview(content: ToolContent[]): string | undefined {
  const text = contentText(content).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function logFailedToolResponse(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  content: ToolContent[],
  startedAt: number,
): void {
  logToolCall(config, {
    ...fields,
    success: false,
    durationMs: Math.round(performance.now() - startedAt),
    error: toolErrorPreview(content),
  });
}

function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

const SHELL_WORKER_BRIDGE_PREFIX = "devspace agents bridge ";
const SHELL_HOST_BRIDGE_PREFIX = "devspace host bridge ";

function parseShellHostBridgeRequest(command: string): Omit<HostManagementRequest, "client_workspace"> | null {
  const trimmed = command.trim();
  if (!trimmed.startsWith(SHELL_HOST_BRIDGE_PREFIX)) return null;
  const payload = trimmed.slice(SHELL_HOST_BRIDGE_PREFIX.length);
  if (payload.length > 4096) throw new Error("Host request is too large.");
  try {
    return z.object({
      operation: z.enum([
        "capabilities", "service.inspect", "service.install", "service.register", "service.restart", "service.unregister",
        "ha.entities", "ha.integrations", "ha.call", "docker.inspect", "docker.validate", "docker.logs",
        "docker.start", "docker.restart", "docker.stop", "deploy.check", "deploy.apply", "deploy.rollback", "git.publish",
      ]),
      project: z.string().optional(), service: z.string().optional(),
      container: z.string().optional(), profile: z.string().optional(),
      prefix: z.string().optional(), entity_id: z.string().optional(),
      receipt: z.string().optional(),
    }).strict().parse(JSON.parse(payload));
  } catch {
    throw new Error("Invalid structured host request.");
  }
}

function parseShellWorkerBridgeRequest(command: string): ShellWorkerBridgeRequest | null {
  const trimmed = command.trim();
  if (!trimmed.startsWith(SHELL_WORKER_BRIDGE_PREFIX)) return null;

  const payload = trimmed.slice(SHELL_WORKER_BRIDGE_PREFIX.length).trim();
  if (!payload) {
    throw new Error("devspace agents bridge requires a JSON request payload.");
  }

  try {
    return shellWorkerBridgeRequestSchema.parse(JSON.parse(payload));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid devspace agents bridge request: ${message}`);
  }
}

async function assertWorkerWorkspace(
  orchestrator: LocalAgentOrchestrator,
  workerId: string,
  workspaceId: string,
): Promise<void> {
  const { record } = await orchestrator.inspect(workerId);
  if (record.workspaceId !== workspaceId) {
    throw new Error(`Worker ${workerId} belongs to a different workspace.`);
  }
}

function textSummary(content: ToolContent[]): {
  lines: number;
  characters: number;
} {
  const text = contentText(content);
  return {
    lines: text.length === 0 ? 0 : text.split("\n").length,
    characters: text.length,
  };
}

function formatMemoryBootstrap(sections: Record<string, string>, truncated: boolean): string {
  const body = Object.entries(sections)
    .map(([file, content]) => `--- ${file} ---\n${content}`)
    .join("\n\n");
  return truncated ? `${body}\n\n[bootstrap truncated; read individual memory files only when needed]` : body;
}

function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n").length
    : content.split("\n").length;
}

function countDiffStats(diff: string | undefined): DiffStats {
  if (!diff) return { additions: 0, removals: 0 };

  let additions = 0;
  let removals = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) removals++;
  }

  return { additions, removals };
}

function newFilePatch(path: string, content: string): string {
  const lines =
    content.length === 0
      ? []
      : content.endsWith("\n")
        ? content.slice(0, -1).split("\n")
        : content.split("\n");
  const hunkLength = lines.length;
  const hunkRange = hunkLength === 0 ? "+0,0" : `+1,${hunkLength}`;
  const body = lines.map((line) => `+${line}`).join("\n");

  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 ${hunkRange} @@`,
    body,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function assetBaseUrl(config: ServerConfig): string {
  return `${config.publicBaseUrl.replace(/\/+$/, "")}/mcp-app-assets`;
}

function uiManifestUrl(): URL {
  return new URL("../dist/ui/.vite/manifest.json", import.meta.url);
}

function readWorkspaceAppManifest(): WorkspaceAppManifest {
  return JSON.parse(readFileSync(uiManifestUrl(), "utf8")) as WorkspaceAppManifest;
}

function getWorkspaceAppManifestEntry(): WorkspaceAppManifestEntry {
  const manifest = readWorkspaceAppManifest();
  const entry = manifest[WORKSPACE_APP_MANIFEST_ENTRY];

  if (!entry?.file) {
    throw new Error(`Missing ${WORKSPACE_APP_MANIFEST_ENTRY} in UI manifest.`);
  }

  return entry;
}

function assetUrl(baseUrl: string, assetPath: string): string {
  return `${baseUrl}/${assetPath.replace(/^\/+/, "")}`;
}

function workspaceAppHtml(config: ServerConfig): string {
  const baseUrl = assetBaseUrl(config);
  const entry = getWorkspaceAppManifestEntry();
  const stylesheets = (entry.css ?? [])
    .map(
      (stylesheet) =>
        `    <link rel="stylesheet" crossorigin href="${assetUrl(baseUrl, stylesheet)}" />`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="${assetUrl(baseUrl, entry.file)}"></script>
${stylesheets}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>`;
}

function appCsp(config: ServerConfig): {
  resourceDomains: string[];
  connectDomains: string[];
} {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, "");
  return {
    resourceDomains: [publicBaseUrl],
    connectDomains: [publicBaseUrl],
  };
}

function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

async function assertWorkspaceAppAssets(): Promise<void> {
  const entry = getWorkspaceAppManifestEntry();
  const candidates = [entry.file, ...(entry.css ?? [])].map(
    (assetPath) => new URL(`../dist/ui/${assetPath}`, import.meta.url),
  );

  for (const candidate of candidates) {
    await access(candidate);
  }
}

function processResult(snapshot: ProcessSnapshot): string {
  const status = snapshot.running
    ? `Process running with session ID ${snapshot.sessionId}.`
    : snapshot.signal
      ? `Process exited after signal ${snapshot.signal}.`
      : `Process exited with code ${snapshot.exitCode ?? "unknown"}.`;
  return snapshot.output ? `${snapshot.output.replace(/\n$/, "")}\n${status}` : status;
}

function processOutputSchema(): z.ZodRawShape {
  return resultOutputSchema({
    sessionId: z.number().optional(),
    running: z.boolean(),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
    wallTimeMs: z.number().nonnegative(),
    outputTruncated: z.boolean(),
  });
}

function processToolResponse(
  tool: "exec_command" | "write_stdin",
  workspaceId: string,
  snapshot: ProcessSnapshot,
  summary: Record<string, unknown>,
) {
  const result = processResult(snapshot);
  const content = [textBlock(result)];
  const outputSummary = textSummary(snapshot.output ? [textBlock(snapshot.output)] : []);
  return {
    content,
    _meta: {
      tool,
      card: {
        workspaceId,
        summary: { ...summary, ...outputSummary },
        payload: { content },
      },
    },
    structuredContent: {
      result,
      sessionId: snapshot.sessionId,
      running: snapshot.running,
      exitCode: snapshot.exitCode,
      signal: snapshot.signal,
      wallTimeMs: snapshot.wallTimeMs,
      outputTruncated: snapshot.outputTruncated,
    },
  };
}

function registerCodexProcessTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
): void {
  registerAppTool(
    server,
    "exec_command",
    {
      title: "Execute command",
      description:
        "Run a command inside an open workspace. Returns its result when it exits during the yield window, otherwise returns a sessionId for write_stdin. Use this for file inspection, tests, builds, package scripts, and long-running processes. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        tty: z
          .boolean()
          .optional()
          .describe("Allocate a pseudo-terminal for interactive commands. Defaults to false."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Initial PTY width. Defaults to 80."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Initial PTY height. Defaults to 24."),
        workingDirectory: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root. Defaults to the workspace root."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait before returning a running session. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, cmd, tty, columns, rows, workingDirectory, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const snapshot = await processSessions.start({
        workspaceId,
        command: cmd,
        cwd,
        workspaceRoot: workspace.root,
        sandboxReadPaths: workspaces.readRoots(workspace),
        sandboxWritePaths: workspaces.writeRoots(workspace),
        tty,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "exec_command",
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: cmd,
        commandLength: cmd.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("exec_command", workspaceId, snapshot, {
        command: cmd,
        workingDirectory: workingDirectory ?? ".",
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      });
    },
  );

  registerAppTool(
    server,
    "write_stdin",
    {
      title: "Write to process",
      description:
        "Poll or write characters to a process returned by exec_command. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.number().describe("Process session identifier returned by exec_command."),
        chars: z.string().optional().describe("Characters to write. Omit or pass an empty string to poll."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this width."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this height."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait for process output or completion. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, sessionId, chars, columns, rows, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      const snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        chars,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "write_stdin",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("write_stdin", workspaceId, snapshot, {
        sessionId,
        charactersWritten: chars?.length ?? 0,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      });
    },
  );
}

export function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  localAgentProviders: LocalAgentProviderAvailability[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  memoryManager?: ProjectMemoryManager,
  localAgentOrchestrator?: LocalAgentOrchestrator,
): McpServer {
  const memory = memoryManager ?? createProjectMemoryManager(config.stateDir);
  const localAgentOrchestratorInstance = localAgentOrchestrator ?? createLocalAgentOrchestrator(
    config,
    createLocalAgentStore(config),
  );
  const server = new McpServer(
    {
      name: "devspace",
      title: "DevSpace",
      version: "0.1.0",
      description:
        "Secure local coding workspace for MCP clients. Provides workspace-scoped file, search, edit, write, and shell tools.",
    },
    {
      instructions: serverInstructions(config),
    },
  );

  registerAppResource(
    server,
    "DevSpace Diff Card",
    WORKSPACE_APP_URI,
    {
      description: "Interactive card for viewing DevSpace file diffs.",
      _meta: {
        ui: {
          csp: appCsp(config),
        },
      },
    },
    async () => {
      await assertWorkspaceAppAssets();
      return {
        contents: [
          {
            uri: WORKSPACE_APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: workspaceAppHtml(config),
            _meta: {
              ui: {
                csp: appCsp(config),
              },
            },
          },
        ],
      };
    },
  );

  const rednoteBridge = createRednoteBridgeRunner();
  const rednoteAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };

  registerAppTool(
    server,
    toolNames.rednoteStatus,
    {
      title: "Check RedNote bridge",
      description:
        "Check whether the approved read-only Xiaohongshu/RedNote host bridge is healthy and ready. This never returns account credentials.",
      inputSchema: {},
      outputSchema: resultOutputSchema(),
      _meta: {},
      annotations: rednoteAnnotations,
    },
    async () => {
      const startedAt = performance.now();
      const result = await invokeRednoteBridge(rednoteBridge, ["status"]);
      logToolCall(config, {
        tool: toolNames.rednoteStatus,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: { result },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.rednoteRead,
    {
      title: "Read public RedNote share",
      description:
        "Read an explicitly supplied public Xiaohongshu/RedNote share URL or copied share text through the approved read-only host bridge. This does not search by keyword, access account credentials, or download video.",
      inputSchema: {
        shareText: z
          .string()
          .min(1)
          .max(4_096)
          .describe("A public Xiaohongshu/RedNote URL or copied public share text supplied by the user."),
      },
      outputSchema: resultOutputSchema(),
      _meta: {},
      annotations: rednoteAnnotations,
    },
    async ({ shareText }) => {
      const startedAt = performance.now();
      const result = await invokeRednoteBridge(rednoteBridge, rednoteReadArgs(shareText));
      logToolCall(config, {
        tool: toolNames.rednoteRead,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: { result },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.hostManage,
    {
      title: "Manage approved local services",
      description: "Invoke a structured, owner-approved macOS host operation through Clawd. Open the exact approved project first. Call capabilities to discover the allowlist. No shell commands, credentials, or arbitrary paths are accepted.",
      inputSchema: {
        workspaceId: z.string(),
        operation: z.enum([
          "capabilities", "service.inspect", "service.install", "service.register", "service.restart", "service.unregister",
          "ha.entities", "ha.integrations", "ha.call",
          "docker.inspect", "docker.validate", "docker.logs", "docker.start", "docker.restart", "docker.stop",
          "deploy.check", "deploy.apply", "deploy.rollback", "git.publish",
        ]),
        project: z.string().optional(),
        service: z.string().optional(),
        container: z.string().optional(),
        profile: z.string().optional(),
        prefix: z.string().optional(),
        entity_id: z.string().optional(),
        receipt: z.string().optional(),
      },
      outputSchema: resultOutputSchema(),
      _meta: {},
      annotations: { readOnlyHint: false, destructiveHint: true,
                     idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, ...request }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const result = await invokeHostManagement({ ...request, client_workspace: workspace.root });
      const formatted = JSON.stringify(result);
      logToolCall(config, { tool: toolNames.hostManage, workspaceId,
                            success: true, durationMs: Math.round(performance.now() - startedAt) });
      return { content: [textBlock(formatted)], structuredContent: { result: formatted } };
    },
  );

  registerAppTool(
    server,
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Open a local project directory as a coding workspace. Call this once before working in a project or worktree, then reuse the returned workspaceId for later file, search, edit, show-changes, and shell calls. By default this opens the actual checkout; set mode=\"worktree\" when you need isolated or parallel work. Open another workspace when changing projects, switching modes, or starting another isolated worktree.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a local project directory inside an allowed root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout, which works in the actual directory. Use worktree for isolated or parallel Git work.",
          ),
        baseRef: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
      },
      outputSchema: {
        workspaceId: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        sourceRoot: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            baseRef: z.string(),
            baseSha: z.string(),
            dirtySource: z.boolean(),
            detached: z.boolean(),
            managed: z.boolean(),
          })
          .optional(),
        agentsFiles: z.array(workspaceAgentsFileOutputSchema).optional(),
        availableAgentsFiles: z.array(workspaceAvailableAgentsFileOutputSchema).optional(),
        skills: z.array(workspaceSkillOutputSchema).optional(),
        agentProviders: z.array(workspaceLocalAgentProviderOutputSchema).optional(),
        agents: z.array(workspaceLocalAgentOutputSchema).optional(),
        skillDiagnostics: z.array(z.unknown()).optional(),
        memoryNamespace: z.string().describe("Opaque stable identifier for this project's memory namespace."),
        memoryFiles: z.array(z.string()).describe("Names of durable memory files already stored for this project."),
        memoryRevision: z.string().describe("Content-derived revision for the complete workspace memory state."),
        memoryBootstrap: z.record(z.string(), z.string()).describe("Compact high-value memory sections loaded automatically for this workspace."),
        memoryBootstrapTruncated: z.boolean(),
        instruction: z.string(),
      },
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, baseRef }, { _meta }) => {
      const startedAt = performance.now();
      const {
        workspace,
        agentsFiles,
        availableAgentsFiles,
        workspaceReused,
        includeBootstrapContext,
      } = await workspaces.openWorkspace(
        { path, mode, baseRef },
        { conversationScopeId: openAiConversationScopeId(_meta) },
      );
      const memoryRoot = workspaces.memoryRoot(workspace);
      const memoryBootstrap = await memory.bootstrap(memoryRoot);
      const memoryFiles = await memory.listFiles(memoryRoot);
      const memoryNamespace = workspaces.memoryNamespaceId(workspace);
      await reviewCheckpoints.initializeWorkspace({
        workspaceId: workspace.id,
        root: workspace.root,
      });
      const cardSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));
      const cardAgentProviders = config.subagents ? localAgentProviders : [];
      const cardAgents = workspace.agentProfiles.map((profile) => {
        const summary = summarizeLocalAgentProfile(profile);
        const availability = cardAgentProviders.find((provider) => provider.name === summary.provider);
        return {
          ...summary,
          providerAvailable: availability?.available,
          providerUnavailableReason: availability?.reason,
        };
      });
      const cardAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));
      const cardAvailableAgentsFiles = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));
      const visibleSkills = includeBootstrapContext ? cardSkills : [];
      const visibleAgentProviders = includeBootstrapContext ? cardAgentProviders : [];
      const visibleAgents = includeBootstrapContext ? cardAgents : [];
      const loadedAgentsFiles = includeBootstrapContext ? cardAgentsFiles : [];
      const availableAgentsFileOutputs = includeBootstrapContext ? cardAvailableAgentsFiles : [];
      const memoryInstruction = "Treat memoryBootstrap as the current compact cross-agent workspace handoff. Keep project memory synchronized automatically at meaningful milestones: update progress.md and next-steps.md when implementation state changes, context.md only for stable project facts, and decisions.md only for durable decisions. Do not write memory for trivial reads or transient discussion; keep files compact and overwrite stale state instead of appending transcripts.";
      const cardInstruction = config.skillsEnabled
        ? `Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, you switch to a different project folder or checkout/worktree mode, or the user requests a new isolated worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file. When a task matches an available skill in skills, read its path before proceeding. For subagent delegation, prefer start_worker, wait_worker, inspect_worker, continue_worker, and stop_worker; if this published host does not expose those worker actions, use the sandbox-safe devspace agents bridge JSON command through bash instead of the ordinary local devspace agents CLI. ${memoryInstruction}`
        : `Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, you switch to a different project folder or checkout/worktree mode, or the user requests a new isolated worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file. For subagent delegation, prefer start_worker, wait_worker, inspect_worker, continue_worker, and stop_worker; if this published host does not expose those worker actions, use the sandbox-safe devspace agents bridge JSON command through bash instead of the ordinary local devspace agents CLI. ${memoryInstruction}`;
      const instruction = workspaceReused
        ? [
            `Workspace already open as ${workspace.id}.`,
            "Reuse this workspaceId for subsequent tool calls. This is the same checkout previously opened for this project in this conversation.",
            "Continue following the project instructions, nested instruction files, skills, agent profiles, and diagnostics previously provided for this workspace. They remain the active workspace context and are not repeated here.",
          ].join("\n\n")
        : workspace.mode === "worktree"
          ? "Use this workspaceId for subsequent tool calls. Follow the project instructions, nested instruction files, skills, agent profiles, and diagnostics returned for this isolated worktree."
          : cardInstruction;
      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            workspaceReused
              ? `Workspace already open as ${workspace.id}.`
              : workspace.mode === "worktree"
                ? `Opened isolated worktree workspace ${workspace.id}.`
                : `Opened workspace ${workspace.id}.`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills: ${visibleSkills.map((skill) => skill.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => provider.available)
              ? `Available subagent providers: ${visibleAgentProviders.filter((provider) => provider.available).map((provider) => provider.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => !provider.available)
              ? `Unavailable subagent providers: ${visibleAgentProviders.filter((provider) => !provider.available).map(formatUnavailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgents.length > 0
              ? `Available subagent profiles: ${visibleAgents.map(formatVisibleAgent).join(", ")}`
              : undefined,
            config.subagents
              ? "Available worker tools: start_worker, wait_worker, inspect_worker, continue_worker, stop_worker."
              : undefined,
            memoryFiles.length > 0
              ? `Project memory: ${memoryFiles.map((file) => file.file).join(", ")}`
              : undefined,
            `Memory revision: ${memoryBootstrap.manifest.revision}`,
            Object.keys(memoryBootstrap.sections).length > 0
              ? `Automatic memory bootstrap:\n${formatMemoryBootstrap(memoryBootstrap.sections, memoryBootstrap.truncated)}`
              : undefined,
            instruction,
          ].filter(Boolean).join("\n"),
        },
      ];
      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: resultContent,
        _meta: {
          tool: "open_workspace",
          card: {
            workspaceId: workspace.id,
            root: workspace.root,
            path: workspace.root,
            mode: workspace.mode,
            workspaceReused,
            includeBootstrapContext,
            sourceRoot: workspace.sourceRoot,
            worktree: workspace.worktree,
            agentsFiles: cardAgentsFiles,
            availableAgentsFiles: cardAvailableAgentsFiles,
            skills: cardSkills,
            agentProviders: cardAgentProviders,
            agents: cardAgents,
            memoryNamespace,
            memoryFiles,
            memoryRevision: memoryBootstrap.manifest.revision,
            memoryBootstrap: memoryBootstrap.sections,
            memoryBootstrapTruncated: memoryBootstrap.truncated,
            instruction: cardInstruction,
            summary: {
              mode: workspace.mode,
              agentsFiles: cardAgentsFiles.length,
              availableAgentsFiles: cardAvailableAgentsFiles.length,
              skills: cardSkills.length,
              agentProviders: cardAgentProviders.length,
              agents: cardAgents.length,
              memoryFiles: memoryFiles.length,
              memoryRevision: memoryBootstrap.manifest.revision,
            },
          },
        },
        structuredContent: {
          workspaceId: workspace.id,
          root: workspace.root,
          mode: workspace.mode,
          sourceRoot: workspace.sourceRoot,
          worktree: workspace.worktree,
          ...(includeBootstrapContext
            ? {
                agentsFiles: loadedAgentsFiles,
                availableAgentsFiles: availableAgentsFileOutputs,
                skills: visibleSkills,
                agentProviders: visibleAgentProviders,
                agents: visibleAgents,
                skillDiagnostics: workspace.skillDiagnostics,
              }
            : {}),
          memoryNamespace,
          memoryFiles: memoryFiles.map((file) => file.file),
          memoryRevision: memoryBootstrap.manifest.revision,
          memoryBootstrap: memoryBootstrap.sections,
          memoryBootstrapTruncated: memoryBootstrap.truncated,
          instruction,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.readProjectMemory,
    {
      title: "Read project memory",
      description:
        "Read a durable project memory file for an open workspace. Memory is scoped to the canonical project root, stored inside the workspace at .devspace/memory/, and persists across sessions. Use for decisions.md, progress.md, next-steps.md, or equivalent concise durable artifacts. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        file: z.string().describe("Memory file name, such as decisions.md, progress.md, or next-steps.md."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, file }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const content = await memory.readFile(workspaces.memoryRoot(workspace), file);

      if (content === undefined) {
        const message = `Memory file not found: ${file}`;
        logToolCall(config, {
          tool: toolNames.readProjectMemory,
          workspaceId,
          path: file,
          success: false,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [{ type: "text" as const, text: message }],
          isError: true,
        };
      }

      logToolCall(config, {
        tool: toolNames.readProjectMemory,
        workspaceId,
        path: file,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [{ type: "text" as const, text: content }],
        _meta: {
          tool: toolNames.readProjectMemory,
          card: {
            workspaceId,
            path: file,
            summary: textSummary([{ type: "text", text: content }]),
            payload: { content: [{ type: "text", text: content }] },
          },
        },
        structuredContent: { result: content },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.writeProjectMemory,
    {
      title: "Write project memory",
      description:
        "Create or overwrite a durable project memory file for an open workspace. Use for concise durable artifacts such as decisions.md, progress.md, or next-steps.md. Memory is stored inside the workspace at .devspace/memory/ and is only for durable project facts, decisions, and checkpoints; do not store secrets, credentials, or transient chain-of-thought there.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        file: z.string().describe("Memory file name, such as decisions.md, progress.md, or next-steps.md."),
        content: z.string().describe("Complete new memory file content."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, file, content }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      await memory.writeFile(workspaces.memoryRoot(workspace), file, content);
      const result = `Wrote project memory file ${file}.`;

      logToolCall(config, {
        tool: toolNames.writeProjectMemory,
        workspaceId,
        path: file,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [{ type: "text" as const, text: result }],
        _meta: {
          tool: toolNames.writeProjectMemory,
          card: {
            workspaceId,
            path: file,
            summary: {
              lines: contentLineCount(content),
              characters: content.length,
            },
            payload: { content: [{ type: "text", text: result }] },
          },
        },
        structuredContent: { result },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.listProjectMemory,
    {
      title: "List project memory",
      description:
        "List durable project memory files for an open workspace. Memory is scoped to the canonical project root, stored inside the workspace at .devspace/memory/, and persists across sessions. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: resultOutputSchema({ files: z.array(z.string()) }),
      ...toolWidgetDescriptorMeta(config, "directory"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const files = await memory.listFiles(workspaces.memoryRoot(workspace));
      const names = files.map((file) => file.file);
      const result = names.length > 0 ? names.join("\n") : "No project memory files.";

      logToolCall(config, {
        tool: toolNames.listProjectMemory,
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [{ type: "text" as const, text: result }],
        _meta: {
          tool: toolNames.listProjectMemory,
          card: {
            workspaceId,
            summary: { files: names.length },
            payload: { files: names },
          },
        },
        structuredContent: { result, files: names },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read a file inside an open workspace. Use this for file inspection instead of shell commands like cat or sed. Call open_workspace first and pass workspaceId.",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read that skill's path before proceeding. Skill paths may be outside the workspace; only advertised SKILL.md files and files under already-loaded skill directories are readable."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path to read, relative to the workspace root. May also be an advertised skill path from open_workspace skills."
              : "File path to read, relative to the workspace root.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const readPath = workspaces.resolveReadPath(workspace, input.path);
      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        {
          cwd: workspace.root,
          root: workspace.root,
          readRoots: readPath.readRoots,
        },
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }
      workspaces.markReadPathLoaded(workspace, readPath);

      const summary = {
        ...textSummary(response.content),
        offset: input.offset ?? 1,
        limited: input.limit !== undefined,
      };
      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.read,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.write,
    {
      title: "Write file",
      description:
        `Create or completely overwrite a file inside an open workspace. Prefer ${toolNames.edit} for targeted changes to existing files. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const absolutePath = workspaces.resolveWritePath(workspace, input.path);
      const response = await writeFileTool({ ...input, path: absolutePath }, {
        cwd: workspace.root,
        root: workspace.root,
        writeRoots: workspaces.writeRoots(workspace),
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.write,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const patch = newFilePatch(input.path, input.content);
      const stats = countDiffStats(patch);
      const summary = {
        ...stats,
        lines: contentLineCount(input.content),
        characters: input.content.length,
      };
      logToolCall(config, {
        tool: toolNames.write,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.write,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: response.content,
              patch,
            },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.edit,
    {
      title: "Edit file",
      description:
        `Edit one file inside an open workspace by replacing exact text blocks. Prefer this over ${toolNames.write} for targeted changes. Each oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit and keep oldText as small as possible while still unique. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              newText: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
      }),
      ...toolWidgetDescriptorMeta(config, "edit"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const absolutePath = workspaces.resolveWritePath(workspace, input.path);
      const response = await editFileTool({ ...input, path: absolutePath }, {
        cwd: workspace.root,
        root: workspace.root,
        writeRoots: workspaces.writeRoots(workspace),
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.edit,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );
      const summary = {
        ...stats,
        editCount: input.edits.length,
      };
      const editResultText = `Edited ${input.path} (+${stats.additions} -${stats.removals}).`;
      const editContent = [textBlock(editResultText)];
      logToolCall(config, {
        tool: toolNames.edit,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: editContent,
        _meta: {
          tool: toolNames.edit,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              diff: response.details?.diff,
              patch: response.details?.patch,
            },
          },
        },
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerAppTool(
      server,
      "apply_patch",
      {
        title: "Apply patch",
        description:
          "Apply one Codex-style patch inside an open workspace. Supports adding, overwriting, updating, deleting, and moving files. Use this for all file modifications. Paths must be relative to the workspace. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          patch: z
            .string()
            .describe("Patch text enclosed by *** Begin Patch and *** End Patch markers."),
        },
        outputSchema: resultOutputSchema({
          additions: z.number(),
          removals: z.number(),
          files: z.array(
            z.object({
              path: z.string(),
              previousPath: z.string().optional(),
              operation: z.enum(["add", "update", "delete", "move"]),
            }),
          ),
        }),
        ...toolWidgetDescriptorMeta(config, "edit"),
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspaceId, patch }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const applied = await applyPatch(workspace.root, patch);
        const paths = applied.files.map((file) => file.path).join(", ");
        const result = `Applied patch to ${applied.files.length} file(s): ${paths}`;
        const content = [textBlock(result)];
        const displayPath = applied.files.length === 1
          ? applied.files[0]?.path
          : `${applied.files.length} files`;

        logToolCall(config, {
          tool: "apply_patch",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "apply_patch",
            card: {
              workspaceId,
              path: displayPath,
              summary: {
                files: applied.files.length,
                additions: applied.additions,
                removals: applied.removals,
              },
              files: applied.files,
              payload: { patch: applied.patch },
            },
          },
          structuredContent: {
            result,
            additions: applied.additions,
            removals: applied.removals,
            files: applied.files,
          },
        };
      },
    );
  }

  registerAppTool(
      server,
      "show_changes",
      {
        title: "Show changes",
        description:
          "Show the changes made in this turn for an open workspace. Call this once after the final related file change and before your final response so the user can review the combined diff. Do not call it after each individual file change.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "show_changes"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const review = await reviewCheckpoints.reviewChanges({
          workspaceId,
          root: workspace.root,
          markReviewed: true,
        });

        const content = [textBlock(review.result)];
        logToolCall(config, {
          tool: "show_changes",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "show_changes",
            card: {
              workspaceId,
              summary: review.summary,
              files: review.files,
              payload: {
                patch: review.patch,
              },
            },
          },
          structuredContent: {
            result: contentText(content),
          },
        };
      },
    );

  if (config.toolMode === "full") {
    registerAppTool(
      server,
      toolNames.grep,
      {
        title: "Grep",
        description:
          "Search file contents inside an open workspace. Use this before broad reads when looking for symbols, text, or usage sites. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("Search pattern."),
          path: z
            .string()
            .optional()
            .describe(
              "Optional path or glob scope relative to the workspace root.",
            ),
          include: z.string().optional().describe("Optional include glob."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const readPath = input.path ? workspaces.resolveReadPath(workspace, input.path) : undefined;
        const response = await grepFilesTool(
          readPath ? { ...input, path: readPath.absolutePath } : input,
          {
            cwd: workspace.root,
            root: workspace.root,
            readRoots: readPath?.readRoots ?? workspaces.readRoots(workspace),
          },
        );

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.grep,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.grep,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.grep,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );

    registerAppTool(
      server,
      toolNames.glob,
      {
        title: "Glob",
        description:
          "Find files by glob pattern inside an open workspace. Use this to discover filenames or narrow file sets before reading. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("File glob pattern."),
          path: z
            .string()
            .optional()
            .describe("Optional path scope relative to the workspace root."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const readPath = input.path ? workspaces.resolveReadPath(workspace, input.path) : undefined;
        const response = await findFilesTool(
          readPath ? { ...input, path: readPath.absolutePath } : input,
          {
            cwd: workspace.root,
            root: workspace.root,
            readRoots: readPath?.readRoots ?? workspaces.readRoots(workspace),
          },
        );

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.glob,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.glob,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.glob,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );

    registerAppTool(
      server,
      toolNames.ls,
      {
        title: "Ls",
        description:
          "List a directory inside an open workspace. Use this for directory inspection before reading files. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          path: z
            .string()
            .describe(
              "Directory path to list, relative to the workspace root.",
            ),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "directory"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const readPath = workspaces.resolveReadPath(workspace, input.path);
        const response = await listDirectoryTool({ ...input, path: readPath.absolutePath }, {
          cwd: workspace.root,
          root: workspace.root,
          readRoots: readPath.readRoots,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.ls,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = textSummary(response.content);
        logToolCall(config, {
          tool: toolNames.ls,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.ls,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );
  }

  const dotAlert = async (workspaceId: string, request: z.infer<typeof dotAlertSchema>) => {
    if (workspaces.getWorkspace(workspaceId).root !== await realpath(DOT_ALERT_WORKSPACE)) {
      return { content: [textBlock("Dot alerts require the approved DevSpace checkout.")], isError: true as const };
    }
    const result = JSON.stringify(await deliverDotAlert(request));
    return { content: [textBlock(result)], structuredContent: { result } };
  };
  registerAppTool(server, "dot_ps5_alert", {
    title: "Send a personal PS5 Pro alert via Housekeeper",
    description: "Send only public PS5 Pro offers you have verified on the approved retailer listing, or an explicitly requested synthetic push test. Use the same event UUID on retries.",
    inputSchema: { workspaceId: z.string(), request: dotAlertSchema },
    outputSchema: resultOutputSchema(),
    _meta: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ workspaceId, request }) => dotAlert(workspaceId, request));

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.shell,
    {
      title: "Bash",
      description: config.toolMode !== "full"
        ? `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, search, file discovery, and directory inspection. In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use command-line tools such as grep, rg, find, ls, and tree for those read-only inspection actions. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read} for direct file reads. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`
        : `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        command: z
          .string()
          .describe(
            `Shell command to run. Must not create or modify project files; use ${toolNames.edit} or ${toolNames.write} for file changes.`,
          ),
        workingDirectory: z
          .string()
          .optional()
          .describe(
            "Optional working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        timeout: z
          .number()
          .positive()
          .max(300)
          .optional()
          .describe("Timeout in seconds. Defaults to 30, max 300."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, workingDirectory, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      try {
        const alert = parseDotAlertCommand(input.command);
        if (alert) {
          if (workingDirectory !== undefined && workingDirectory !== ".") {
            return { content: [textBlock("Dot alerts require workingDirectory '.'.")], isError: true };
          }
          return await dotAlert(workspaceId, alert);
        }
      } catch {
        return { content: [textBlock("Invalid or unavailable Dot alert request.")], isError: true };
      }
      const cwd = workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );
      let response: Awaited<ReturnType<typeof runShellTool>> | undefined;
      let hostBridgeRequest: Omit<HostManagementRequest, "client_workspace"> | null = null;
      let bridgeRequest: ShellWorkerBridgeRequest | null = null;
      try {
        hostBridgeRequest = parseShellHostBridgeRequest(input.command);
        bridgeRequest = parseShellWorkerBridgeRequest(input.command);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        response = { content: [textBlock(message)], isError: true };
      }

      if (hostBridgeRequest) {
        try {
          const result = await invokeHostManagement({
            ...hostBridgeRequest,
            client_workspace: workspace.root,
          });
          response = { content: [textBlock(JSON.stringify(result))] };
        } catch (error) {
          response = { content: [textBlock(error instanceof Error ? error.message : "Host request failed.")],
                       isError: true };
        }
      } else if (bridgeRequest) {
        if (!config.subagents) {
          response = {
            content: [textBlock("DevSpace subagents are disabled for this server.")],
            isError: true,
          };
        } else {
          try {
            switch (bridgeRequest.op) {
              case "start": {
                const { record, fallbackUsed } = await localAgentOrchestratorInstance.start({
                  workspaceId,
                  workspaceRoot: workspace.root,
                  grantScopeRoot: workspaces.grantScopeRoot(workspace),
                  target: bridgeRequest.target,
                  prompt: bridgeRequest.prompt,
                  model: bridgeRequest.model,
                  thinking: bridgeRequest.thinking,
                  fallback: bridgeRequest.fallback,
                  executionTimeoutSeconds: bridgeRequest.executionTimeoutSeconds,
                });
                response = {
                  content: [textBlock(JSON.stringify({
                    workerId: record.id,
                    status: record.status,
                    provider: record.provider,
                    profile: record.profileName,
                    model: record.model,
                    thinking: record.thinking,
                    executionTimeoutSeconds: record.executionTimeoutSeconds,
                    fallbackUsed,
                  }))],
                };
                break;
              }
              case "wait": {
                await assertWorkerWorkspace(
                  localAgentOrchestratorInstance,
                  bridgeRequest.workerId,
                  workspaceId,
                );
                const { record, timedOut } = await localAgentOrchestratorInstance.wait(
                  bridgeRequest.workerId,
                  bridgeRequest.timeoutSeconds ?? 300,
                );
                response = {
                  content: [textBlock(JSON.stringify({
                    workerId: record.id,
                    status: record.status,
                    provider: record.provider,
                    profile: record.profileName,
                    latestResponse: record.latestResponse,
                    error: record.error,
                    timedOut,
                  }))],
                };
                break;
              }
              case "inspect": {
                await assertWorkerWorkspace(
                  localAgentOrchestratorInstance,
                  bridgeRequest.workerId,
                  workspaceId,
                );
                const { record, checkpoint, elapsedSeconds, remainingExecutionSeconds } =
                  await localAgentOrchestratorInstance.inspect(bridgeRequest.workerId, {
                    reviewCheckpoints,
                  });
                response = {
                  content: [textBlock(JSON.stringify({
                    workerId: record.id,
                    status: record.status,
                    provider: record.provider,
                    profile: record.profileName,
                    model: record.model,
                    thinking: record.thinking,
                    latestResponse: record.latestResponse,
                    error: record.error,
                    providerSessionId: record.providerSessionId,
                    elapsedSeconds,
                    remainingExecutionSeconds,
                    changedFiles: checkpoint?.files ?? [],
                    checkpointSummary: checkpoint?.summary,
                    patchPreview: checkpoint?.patchPreview,
                    patchPreviewTruncated: checkpoint?.patchPreviewTruncated,
                  }))],
                };
                break;
              }
              case "continue": {
                await assertWorkerWorkspace(
                  localAgentOrchestratorInstance,
                  bridgeRequest.workerId,
                  workspaceId,
                );
                const record = await localAgentOrchestratorInstance.continue(
                  bridgeRequest.workerId,
                  {
                    prompt: bridgeRequest.prompt,
                    model: bridgeRequest.model,
                    thinking: bridgeRequest.thinking,
                    executionTimeoutSeconds: bridgeRequest.executionTimeoutSeconds,
                  },
                );
                response = {
                  content: [textBlock(JSON.stringify({
                    workerId: record.id,
                    status: record.status,
                    provider: record.provider,
                    profile: record.profileName,
                    model: record.model,
                    thinking: record.thinking,
                    executionTimeoutSeconds: record.executionTimeoutSeconds,
                  }))],
                };
                break;
              }
              case "stop": {
                await assertWorkerWorkspace(
                  localAgentOrchestratorInstance,
                  bridgeRequest.workerId,
                  workspaceId,
                );
                const record = await localAgentOrchestratorInstance.stop(bridgeRequest.workerId);
                response = {
                  content: [textBlock(JSON.stringify({
                    workerId: record.id,
                    status: record.status,
                  }))],
                };
                break;
              }
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            response = { content: [textBlock(message)], isError: true };
          }
        }
      } else if (!response) {
        response = await runShellTool(input, {
          cwd,
          root: workspace.root,
          workspaceId,
          readRoots: workspaces.readRoots(workspace),
          writeRoots: workspaces.writeRoots(workspace),
          sandbox: config,
        });
      }

      if (!response) {
        response = {
          content: [textBlock("DevSpace shell bridge produced no response.")],
          isError: true,
        };
      }

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: input.command,
          commandLength: input.command.length,
        }, response.content, startedAt);
        return response;
      }

      const summary = {
        command: input.command,
        workingDirectory: workingDirectory ?? ".",
        ...textSummary(response.content),
      };
      logToolCall(config, {
        tool: toolNames.shell,
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: input.command,
        commandLength: input.command.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.shell,
          card: {
            workspaceId,
            path: workingDirectory,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerCodexProcessTools(server, config, workspaces, processSessions);
  }

  if (config.artifactsEnabled && isArtifactDownloadSupportedPlatform()) {
    registerArtifactTools(server, {
      config,
      workspaces,
      incomingArtifactAdapters,
    });
  }

  if (config.subagents) {
    registerLocalAgentWorkerTools(server, config, workspaces, reviewCheckpoints, localAgentOrchestratorInstance);
  }

  return server;
}

function registerLocalAgentWorkerTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  orchestrator: LocalAgentOrchestrator,
): void {
  const WORKER_TOOL_ANNOTATIONS = {
    startWorker: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    waitWorker: { readOnlyHint: true },
    inspectWorker: { readOnlyHint: true },
    continueWorker: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    stopWorker: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  };

  registerAppTool(
    server,
    toolNames.startWorker,
    {
      title: "Start worker",
      description:
        "Start a subagent worker for an open workspace. The target can be a profile name returned by open_workspace or a built-in provider name. Returns immediately with a workerId; call wait_worker to collect the result. On macOS, workers are wrapped in the configured Seatbelt workspace sandbox by default; this reduces local authority but is not equivalent to a dedicated OS account or container.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        target: z.string().describe("Subagent profile name, built-in provider name, or existing worker id for a follow-up."),
        prompt: z.string().min(1).describe("Self-contained prompt for the worker."),
        model: z.string().optional().describe("Optional model override for the provider."),
        thinking: z.string().optional().describe("Optional thinking/effort level override."),
        fallback: z
          .boolean()
          .optional()
          .describe(
            "If true (the default), fall back when the requested provider is unavailable and, on a first turn only, when it returns a recoverable quota/rate-limit/capacity error. Existing provider sessions are never silently moved to another provider.",
          ),
        executionTimeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(7200)
          .optional()
          .describe("Maximum worker runtime in seconds. Defaults to 600. Raise only for tasks known to need longer-running commands."),
      },
      outputSchema: startWorkerOutputSchema,
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: WORKER_TOOL_ANNOTATIONS.startWorker,
    },
    async ({ workspaceId, target, prompt, model, thinking, fallback, executionTimeoutSeconds }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const { record, fallbackUsed } = await orchestrator.start({
        workspaceId,
        workspaceRoot: workspace.root,
        grantScopeRoot: workspaces.grantScopeRoot(workspace),
        target,
        prompt,
        model,
        thinking,
        fallback,
        executionTimeoutSeconds,
      });
      const result = fallbackUsed
        ? `Started worker ${record.id} for ${record.profileName}. The requested provider was unavailable; fell back to ${record.provider}.`
        : `Started worker ${record.id} for ${record.profileName} using ${record.provider}.`;
      logToolCall(config, {
        tool: toolNames.startWorker,
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          workerId: record.id,
          status: record.status,
          provider: record.provider,
          profile: record.profileName,
          model: record.model,
          thinking: record.thinking,
          executionTimeoutSeconds: record.executionTimeoutSeconds,
          chosenProvider: record.provider,
          chosenProfile: record.profileName,
          fallbackUsed,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.waitWorker,
    {
      title: "Wait for worker",
      description:
        "Wait until a worker reaches a terminal status (idle, error, stopped, or timed_out) or the wait timeout expires. The wait timeout does not stop the worker; the worker's separate execution deadline does.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workerId: z.string().describe("Worker identifier returned by start_worker."),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .default(300)
          .describe("Wait timeout in seconds. Defaults to 300, max 3600."),
      },
      outputSchema: waitWorkerOutputSchema,
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: WORKER_TOOL_ANNOTATIONS.waitWorker,
    },
    async ({ workspaceId, workerId, timeoutSeconds }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      await assertWorkerWorkspace(orchestrator, workerId, workspaceId);
      const { record, timedOut } = await orchestrator.wait(workerId, timeoutSeconds);
      const result = timedOut
        ? `Worker ${workerId} is still ${record.status} after ${timeoutSeconds}s. The worker was not stopped.`
        : `Worker ${workerId} finished with status ${record.status}.`;
      logToolCall(config, {
        tool: toolNames.waitWorker,
        workspaceId,
        success: !timedOut && record.status !== "error" && record.status !== "timed_out",
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          workerId: record.id,
          status: record.status,
          provider: record.provider,
          profile: record.profileName,
          executionTimeoutSeconds: record.executionTimeoutSeconds,
          latestResponse: record.latestResponse,
          error: record.error,
          timedOut,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.inspectWorker,
    {
      title: "Inspect worker",
      description:
        "Return the current status, provider, profile, model, thinking, latest response, provider session id, execution timing, changed-file metadata, and a bounded patch preview when review data is available.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workerId: z.string().describe("Worker identifier returned by start_worker."),
      },
      outputSchema: inspectWorkerOutputSchema,
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: WORKER_TOOL_ANNOTATIONS.inspectWorker,
    },
    async ({ workspaceId, workerId }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      await assertWorkerWorkspace(orchestrator, workerId, workspaceId);
      const { record, checkpoint, elapsedSeconds, remainingExecutionSeconds } = await orchestrator.inspect(workerId, { reviewCheckpoints });
      const result = `Worker ${workerId} status: ${record.status}.`;
      logToolCall(config, {
        tool: toolNames.inspectWorker,
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          workerId: record.id,
          status: record.status,
          provider: record.provider,
          profile: record.profileName,
          model: record.model,
          thinking: record.thinking,
          executionTimeoutSeconds: record.executionTimeoutSeconds,
          latestResponse: record.latestResponse,
          error: record.error,
          providerSessionId: record.providerSessionId,
          elapsedSeconds,
          remainingExecutionSeconds,
          changedFiles: checkpoint?.files ?? [],
          checkpointSummary: checkpoint?.summary,
          patchPreview: checkpoint?.patchPreview,
          patchPreviewTruncated: checkpoint?.patchPreviewTruncated,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.continueWorker,
    {
      title: "Continue worker",
      description:
        "Send a follow-up prompt to an existing worker. The follow-up resumes the same provider conversation/session id, so context is preserved.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workerId: z.string().describe("Worker identifier returned by start_worker."),
        prompt: z.string().min(1).describe("Follow-up prompt for the worker."),
        model: z.string().optional().describe("Optional model override for the provider."),
        thinking: z.string().optional().describe("Optional thinking/effort level override."),
        executionTimeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(7200)
          .optional()
          .describe("Maximum runtime for this continuation in seconds. Defaults to the worker's current runtime limit."),
      },
      outputSchema: workerBaseOutputSchema,
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: WORKER_TOOL_ANNOTATIONS.continueWorker,
    },
    async ({ workspaceId, workerId, prompt, model, thinking, executionTimeoutSeconds }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      await assertWorkerWorkspace(orchestrator, workerId, workspaceId);
      const record = await orchestrator.continue(workerId, { prompt, model, thinking, executionTimeoutSeconds });
      const result = `Continuing worker ${record.id} for ${record.profileName} using ${record.provider}.`;
      logToolCall(config, {
        tool: toolNames.continueWorker,
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          workerId: record.id,
          status: record.status,
          provider: record.provider,
          profile: record.profileName,
          model: record.model,
          thinking: record.thinking,
          executionTimeoutSeconds: record.executionTimeoutSeconds,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.stopWorker,
    {
      title: "Stop worker",
      description:
        "Best-effort stop a running or starting worker. Terminal workers are returned unchanged.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workerId: z.string().describe("Worker identifier returned by start_worker."),
      },
      outputSchema: stopWorkerOutputSchema,
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: WORKER_TOOL_ANNOTATIONS.stopWorker,
    },
    async ({ workspaceId, workerId }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      await assertWorkerWorkspace(orchestrator, workerId, workspaceId);
      const record = await orchestrator.stop(workerId);
      const result = `Worker ${workerId} status: ${record.status}.`;
      logToolCall(config, {
        tool: toolNames.stopWorker,
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          workerId: record.id,
          status: record.status,
        },
      };
    },
  );
}

export interface CreateServerOptions {
  incomingArtifactAdapters?: readonly IncomingArtifactAdapter[];
}

export function createServer(
  config = loadConfig(),
  options: CreateServerOptions = {},
): RunningServer {
  if (config.subagents) {
    ensureDevspaceDefaultSkills({
      ...process.env,
      DEVSPACE_CONFIG_DIR: dirname(config.devspaceSkillsDir),
    });
  }
  const incomingArtifactAdapters = options.incomingArtifactAdapters
    ?? [createOpenAIIncomingArtifactAdapter()];
  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const transports = new McpSessionRegistry<Transport>();
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir, config.publicBaseUrl, config.logging.trustProxy);
  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });
  const workspaceStore = createWorkspaceStore(config.stateDir);
  const pathGrants = createPathGrantStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore, pathGrants);
  const localAgentStore = createLocalAgentStore(config);
  const localAgentOrchestrator = createLocalAgentOrchestrator(config, localAgentStore);
  const reviewCheckpoints = createReviewCheckpointManager();
  const processSessions = new ProcessSessionManager({ sandbox: config });
  const localAgentProviders = config.subagents
    ? getLocalAgentProviderAvailabilitySnapshot()
    : [];

  const logSessionCloseResults = (
    reason: "idle_timeout" | "server_shutdown",
    results: McpSessionCloseResult[],
  ) => {
    for (const result of results) {
      if (result.error) {
        logEvent(config.logging, "warn", "mcp_session_close_failed", {
          reason,
          sessionIdPrefix: sessionIdPrefix(result.sessionId),
          error:
            result.error instanceof Error
              ? result.error.message
              : String(result.error),
        });
        continue;
      }

      logEvent(config.logging, "info", "mcp_session_closed", {
        reason,
        sessionIdPrefix: sessionIdPrefix(result.sessionId),
      });
    }
  };

  const sessionCleanupTimer = setInterval(() => {
    void transports
      .closeIdle(MCP_SESSION_IDLE_TIMEOUT_MS)
      .then((results) => logSessionCloseResults("idle_timeout", results));
  }, MCP_SESSION_CLEANUP_INTERVAL_MS);
  sessionCleanupTimer.unref();
  const tailscaleFunnelWatchdog = startTailscaleFunnelWatchdog({
    enabled: config.tailscaleFunnelWatch ?? new URL(config.publicBaseUrl).hostname.toLowerCase().endsWith(".ts.net"),
    publicBaseUrl: config.publicBaseUrl,
    port: config.port,
    logging: config.logging,
  });

  if (config.logging.trustProxy) {
    // DevSpace sits behind one local reverse-proxy hop (for example Tailscale
    // Serve/Funnel). Trust that hop, not arbitrary client-supplied chains.
    app.set("trust proxy", 1);
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    res.locals.requestId = requestId;

    res.on("finish", () => {
      const path = requestPath(req);
      if (!config.logging.requests) return;
      if (req.header("user-agent") === "openai-mcp/devspace-funnel-watch") return;
      if (!config.logging.assets && path.startsWith("/mcp-app-assets")) return;

      const location = res.getHeader("location");
      let redirectOutcome: string | undefined;
      if (typeof location === "string") {
        try {
          const redirectUrl = new URL(location);
          if (redirectUrl.hostname === "chatgpt.com") {
            redirectOutcome = redirectUrl.searchParams.has("code")
              ? "authorization_code"
              : redirectUrl.searchParams.has("error")
                ? `oauth_error:${redirectUrl.searchParams.get("error")}`
                : "chatgpt_redirect";
          }
        } catch {
          redirectOutcome = "invalid_redirect";
        }
      }

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        redirectOutcome,
        ...requestLogFields(req, config),
      });
    });

    next();
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(config.publicBaseUrl),
      baseUrl: new URL(config.publicBaseUrl),
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
    }),
  );

  // Some MCP hosts still probe the legacy path-aware locations. Keep these
  // aliases alongside the RFC 9728 route emitted by mcpAuthRouter so OAuth
  // setup works across ChatGPT and older MCP clients.
  const protectedResourceMetadata = {
    resource: resourceServerUrl.href,
    authorization_servers: [new URL(config.publicBaseUrl).href],
    scopes_supported: config.oauth.scopes,
    resource_name: "DevSpace",
  };
  const sendProtectedResourceMetadata = (_req: Request, res: Response) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(protectedResourceMetadata);
  };
  app.get("/.well-known/oauth-protected-resource", sendProtectedResourceMetadata);
  app.get("/mcp/.well-known/oauth-protected-resource", sendProtectedResourceMetadata);
  // ChatGPT also probes the legacy OpenID discovery URL during app setup.
  // It uses the same OAuth authorization-server metadata in this deployment.
  app.get("/.well-known/openid-configuration", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      issuer: new URL(config.publicBaseUrl).href,
      authorization_endpoint: new URL("/authorize", config.publicBaseUrl).href,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint: new URL("/token", config.publicBaseUrl).href,
      token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      scopes_supported: config.oauth.scopes,
      revocation_endpoint: new URL("/revoke", config.publicBaseUrl).href,
      revocation_endpoint_auth_methods_supported: ["client_secret_post"],
      registration_endpoint: new URL("/register", config.publicBaseUrl).href,
    });
  });

  app.options("/mcp-app-assets/{*asset}", (_req, res) => {
    setAssetHeaders(res);
    res.sendStatus(204);
  });

  app.use(
    "/mcp-app-assets",
    express.static(uiBuildDirectory(), {
      immutable: true,
      maxAge: "1y",
      fallthrough: false,
      setHeaders: setAssetHeaders,
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.all("/mcp", async (req, res) => {
    const requestId = res.locals.requestId as string | undefined;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);
    // ChatGPT freezes an app's action list during publication before completing
    // OAuth. Let it perform only the standard MCP discovery handshake; every
    // workspace, file, and command operation still requires a bearer token.
    const discoveryRequest = initializeRequest
      || req.body?.method === "notifications/initialized"
      || req.body?.method === "tools/list";

    if (!discoveryRequest) {
      await new Promise<void>((resolve, reject) => {
        bearerAuth(req, res, (error?: unknown) => {
          if (error) reject(error);
          else resolve();
        });
      });
      if (res.headersSent) return;
    }

    if (!discoveryRequest && (!req.auth?.resource || !checkResourceAllowed({ requestedResource: req.auth.resource, configuredResource: resourceServerUrl }))) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }

    const statelessTransport = prefersStatelessMcpTransport(req.header("user-agent"));
    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      sessionIdPresent: Boolean(sessionId),
      sessionIdPrefix: sessionIdPrefix(sessionId),
      isInitialize: initializeRequest,
      statelessTransport,
    });

    try {
      let transport: Transport | undefined;
      const connectTransport = async (candidate: Transport) => {
        const server = createMcpServer(
          config,
          workspaces,
          reviewCheckpoints,
          processSessions,
          localAgentProviders,
          incomingArtifactAdapters,
          undefined,
          localAgentOrchestrator,
        );
        await server.connect(candidate);
      };

      if (statelessTransport) {
        // OpenAI's hosted MCP client reconnects aggressively and may discard
        // mcp-session-id between requests. Keep its transport stateless so a
        // reconnect never depends on an in-memory session surviving here.
        transport = new StreamableHTTPServerTransport();
        await connectTransport(transport);
      } else if (sessionId) {
        transport = transports.get(sessionId);
        if (!transport) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
      } else if (initializeRequest) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (transport) transports.register(newSessionId, transport);
            logEvent(config.logging, "info", "mcp_session_created", {
              requestId,
              sessionIdPrefix: sessionIdPrefix(newSessionId),
              ...requestLogFields(req, config),
            });
          },
        });

        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId && transports.remove(closedSessionId)) {
            logEvent(config.logging, "info", "mcp_session_closed", {
              reason: "transport_close",
              sessionIdPrefix: sessionIdPrefix(closedSessionId),
            });
          }
        };

        await connectTransport(transport);
      } else {
        // Some MCP hosts do not retain mcp-session-id between requests. The
        // protocol permits stateless transports; authorization above still
        // protects every non-discovery operation.
        transport = new StreamableHTTPServerTransport();
        await connectTransport(transport);
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  let closePromise: Promise<void> | undefined;
  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        clearInterval(sessionCleanupTimer);
        tailscaleFunnelWatchdog.close();
        const results = await transports.closeAll();
        logSessionCloseResults("server_shutdown", results);
        processSessions.shutdown();
        oauthProvider.close();
        workspaceStore.close?.();
        localAgentStore.close();
      })();
      return closePromise;
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close, localAgentProviders } = createServer();
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `devspace listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy ? "enabled" : "disabled"}`);
    const artifactDownloadStatus = !config.artifactsEnabled
      ? "disabled"
      : isArtifactDownloadSupportedPlatform()
        ? "enabled"
        : `unsupported on ${process.platform}`;
    console.log(`native artifact download: ${artifactDownloadStatus}`);
    if (config.subagents) {
      console.log(`subagent providers: ${formatLocalAgentProviderAvailabilitySummary(localAgentProviders)}`);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };
  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}
