import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const HOST_BRIDGE = join(homedir(), "Library", "Application Support", "Clawd", "bin", "clawd-host");

export interface HostManagementRequest {
  operation: string;
  project?: string;
  service?: string;
  container?: string;
  profile?: string;
  prefix?: string;
  entity_id?: string;
  receipt?: string;
  client_workspace: string;
}

export function invokeHostManagement(request: HostManagementRequest): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile(HOST_BRIDGE, [JSON.stringify(request)], {
      encoding: "utf8",
      timeout: 275_000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || "Host management bridge failed."));
        return;
      }
      try {
        const result: unknown = JSON.parse(stdout);
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new Error("unexpected host response");
        }
        resolve(result as Record<string, unknown>);
      } catch {
        reject(new Error("Host management bridge returned invalid JSON."));
      }
    });
  });
}
