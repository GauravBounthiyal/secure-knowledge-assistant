import { spawn, type ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PROJECT_ROOT } from "../config.js";

export interface ToolResult {
  isError: boolean;
  text: string;
  structured: unknown;
  ms: number;
}

/** What a tool call returned, reduced to what comparisons need. */
export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const started = performance.now();
  const response = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown;
  };
  return {
    isError: response.isError === true,
    text: (response.content ?? []).map((c) => c.text ?? "").join("\n"),
    structured: response.structuredContent ?? null,
    ms: performance.now() - started,
  };
}

/** A child process whose output is captured (for log scanning) and which can be stopped cleanly. */
export class ChildServer {
  readonly output: string[] = [];
  port = 0;
  private child: ChildProcess | null = null;

  /** Starts the evaluation HTTP server (support/serve.ts) and resolves when it is listening. */
  async start(env: NodeJS.ProcessEnv = {}): Promise<void> {
    const child = spawn(process.execPath, ["--import", "tsx", "evaluation/support/serve.ts"], {
      cwd: PROJECT_ROOT,
      env: { PATH: process.env["PATH"] ?? "", DATABASE_URL: process.env["DATABASE_URL"] ?? "", ...passthrough(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => this.output.push(chunk.toString()));
    this.port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("evaluation server did not start in 90s")), 90_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        this.output.push(text);
        const match = /EVAL_SERVER_READY (\d+)/.exec(text);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`evaluation server exited early (code ${code}); output: ${this.output.join("").slice(0, 400)}`));
      });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    const child = this.child;
    // A child killed by a signal has exitCode null and signalCode set; either means "already stopped".
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 15_000).unref();
    });
  }

  log(): string {
    return this.output.join("");
  }
}

/** Only the non-secret settings the child needs; no LLM variables are ever forwarded. */
function passthrough(): NodeJS.ProcessEnv {
  const keep = [
    "EMBEDDING_PROVIDER", "EMBEDDING_MODEL", "EMBEDDING_DIMENSIONS", "OLLAMA_BASE_URL", "EMBEDDING_BATCH_SIZE", "EMBEDDING_CONCURRENCY",
    "EMBEDDING_TIMEOUT_MS", "EMBEDDING_MAX_RETRIES", "RETRIEVAL_VECTOR_CANDIDATES", "RETRIEVAL_KEYWORD_CANDIDATES",
    "RETRIEVAL_MERGED_CANDIDATES", "RETRIEVAL_FINAL_RESULTS", "RETRIEVAL_RRF_K", "RERANKER_PROVIDER", "RERANKER_MODEL", "RERANKER_CACHE_DIR",
    "AGENT_MIN_RELEVANCE_SCORE", "AGENT_TIMEOUT_MS", "AGENT_VERIFY_CLAIMS", "HOME",
  ];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}

export async function connectHttp(baseUrl: string, apiKey: string | null): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: apiKey === null ? {} : { headers: { Authorization: `Bearer ${apiKey}` } },
  });
  const client = new Client({ name: "evaluation", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

export interface StdioConnection {
  client: Client;
  stderr: string[];
}

/** Starts the real stdio MCP server (src/mcp/stdio.ts) as a child process with the key in its environment. */
export async function connectStdio(apiKey: string): Promise<StdioConnection> {
  const stderr: string[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/mcp/stdio.ts"],
    cwd: PROJECT_ROOT,
    env: { PATH: process.env["PATH"] ?? "", DATABASE_URL: process.env["DATABASE_URL"] ?? "", SKA_API_KEY: apiKey, ...passthrough() } as Record<string, string>,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  const client = new Client({ name: "evaluation-stdio", version: "0.0.0" });
  await client.connect(transport);
  return { client, stderr };
}

/** Runs the stdio server with a key that must be rejected at startup; returns what it printed and its exit code. */
export async function spawnStdioExpectFailure(apiKey: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/stdio.ts"], {
    cwd: PROJECT_ROOT,
    env: { PATH: process.env["PATH"] ?? "", DATABASE_URL: process.env["DATABASE_URL"] ?? "", SKA_API_KEY: apiKey, ...passthrough() },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { code, stdout, stderr };
}
