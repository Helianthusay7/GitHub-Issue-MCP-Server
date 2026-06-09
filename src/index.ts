import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ShapeOutput, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const server = new McpServer({
  name: "github-issue-mcp-server",
  version: "0.1.0",
});

type Json =
  | string
  | number
  | boolean
  | null
  | Json[]
  | { [key: string]: Json };

type QueryValue = string | number | boolean | string[] | number[] | undefined;
type Query = Record<string, QueryValue>;

type ToolResult = CallToolResult;

const ownerRepoSchema = {
  owner: z.string().min(1).describe("Repository owner or organization"),
  repo: z.string().min(1).describe("Repository name"),
};

const issueNumberSchema = {
  issue_number: z.number().int().positive().describe("Issue number"),
};

function requireToken(): string {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error(
      "GITHUB_TOKEN is not set. Create a fine-grained GitHub token and expose it to this MCP server.",
    );
  }

  return token;
}

function apiBaseUrl(): string {
  return (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
}

function repoPath(owner: string, repo: string, suffix: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}

function cleanBody<T extends Record<string, unknown>>(body: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

function appendQuery(url: URL, query?: Query): void {
  if (!query) return;

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;

    if (Array.isArray(value)) {
      if (value.length > 0) {
        url.searchParams.set(key, value.join(","));
      }
      continue;
    }

    url.searchParams.set(key, String(value));
  }
}

async function githubRequest<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  options: { query?: Query; body?: Record<string, unknown> } = {},
): Promise<T> {
  const url = new URL(`${apiBaseUrl()}${path}`);
  appendQuery(url, options.query);

  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${requireToken()}`,
      "Content-Type": "application/json",
      "User-Agent": "github-issue-mcp-server",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: options.body ? JSON.stringify(cleanBody(options.body)) : undefined,
  });

  if (response.status === 204) {
    return { ok: true } as T;
  }

  const text = await response.text();
  const data = text.length > 0 ? safeJson(text) : null;

  if (!response.ok) {
    const message =
      typeof data === "object" && data !== null && "message" in data
        ? String((data as { message: unknown }).message)
        : text;
    throw new Error(`GitHub API ${response.status} ${response.statusText}: ${message}`);
  }

  return data as T;
}

function safeJson(text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

function jsonResult(value: unknown): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2),
      },
    ],
  };
}

function errorResult(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function registerTool(
  name: string,
  description: string,
  inputSchema: ZodRawShapeCompat,
  handler: (input: any) => Promise<unknown>,
): void {
  server.tool(
    name,
    description,
    inputSchema,
    async (input: ShapeOutput<ZodRawShapeCompat>): Promise<CallToolResult> => {
      try {
        return jsonResult(await handler(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

registerTool(
  "list_issues",
  "List issues in a repository. Pull requests are filtered out by default because GitHub's issues API returns both.",
  {
    ...ownerRepoSchema,
    state: z.enum(["open", "closed", "all"]).default("open"),
    labels: z.array(z.string()).optional().describe("Labels to match. GitHub treats this as AND."),
    assignee: z.string().optional().describe("GitHub username, none, *, or omitted"),
    creator: z.string().optional().describe("GitHub username of the issue creator"),
    mentioned: z.string().optional().describe("GitHub username mentioned in the issue"),
    since: z.string().datetime().optional().describe("Only issues updated at or after this ISO timestamp"),
    sort: z.enum(["created", "updated", "comments"]).default("updated"),
    direction: z.enum(["asc", "desc"]).default("desc"),
    per_page: z.number().int().min(1).max(100).default(30),
    page: z.number().int().min(1).default(1),
    include_pull_requests: z.boolean().default(false),
  },
  async ({ owner, repo, include_pull_requests, ...query }) => {
    const issues = await githubRequest<Array<Record<string, unknown>>>(
      "GET",
      repoPath(owner, repo, "/issues"),
      { query },
    );

    return include_pull_requests
      ? issues
      : issues.filter((issue) => !("pull_request" in issue));
  },
);

registerTool(
  "get_issue",
  "Get a single issue by number.",
  {
    ...ownerRepoSchema,
    ...issueNumberSchema,
  },
  async ({ owner, repo, issue_number }) =>
    githubRequest("GET", repoPath(owner, repo, `/issues/${issue_number}`)),
);

registerTool(
  "search_issues",
  "Search GitHub issues using GitHub's search query syntax. Add repo:owner/name to restrict to one repository.",
  {
    q: z.string().min(1).describe("GitHub issue search query, for example: repo:owner/name is:issue is:open label:bug"),
    sort: z.enum(["comments", "reactions", "reactions-+1", "reactions--1", "reactions-smile", "reactions-thinking_face", "reactions-heart", "reactions-tada", "interactions", "created", "updated"]).optional(),
    order: z.enum(["asc", "desc"]).default("desc"),
    per_page: z.number().int().min(1).max(100).default(30),
    page: z.number().int().min(1).default(1),
  },
  async (query) => githubRequest("GET", "/search/issues", { query }),
);

registerTool(
  "create_issue",
  "Create a new issue.",
  {
    ...ownerRepoSchema,
    title: z.string().min(1),
    body: z.string().optional(),
    labels: z.array(z.string()).optional(),
    assignees: z.array(z.string()).optional(),
    milestone: z.number().int().positive().optional(),
  },
  async ({ owner, repo, ...body }) =>
    githubRequest("POST", repoPath(owner, repo, "/issues"), { body }),
);

registerTool(
  "comment_issue",
  "Add a comment to an issue.",
  {
    ...ownerRepoSchema,
    ...issueNumberSchema,
    body: z.string().min(1),
  },
  async ({ owner, repo, issue_number, body }) =>
    githubRequest("POST", repoPath(owner, repo, `/issues/${issue_number}/comments`), {
      body: { body },
    }),
);

registerTool(
  "update_issue",
  "Update issue metadata, title/body, assignees, labels, milestone, or state.",
  {
    ...ownerRepoSchema,
    ...issueNumberSchema,
    title: z.string().min(1).optional(),
    body: z.string().optional(),
    assignees: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    milestone: z.union([z.number().int().positive(), z.null()]).optional(),
    state: z.enum(["open", "closed"]).optional(),
    state_reason: z.enum(["completed", "not_planned", "reopened"]).optional(),
  },
  async ({ owner, repo, issue_number, ...body }) =>
    githubRequest("PATCH", repoPath(owner, repo, `/issues/${issue_number}`), { body }),
);

registerTool(
  "add_labels",
  "Add labels to an issue without replacing existing labels.",
  {
    ...ownerRepoSchema,
    ...issueNumberSchema,
    labels: z.array(z.string()).min(1),
  },
  async ({ owner, repo, issue_number, labels }) =>
    githubRequest("POST", repoPath(owner, repo, `/issues/${issue_number}/labels`), {
      body: { labels },
    }),
);

registerTool(
  "remove_label",
  "Remove one label from an issue.",
  {
    ...ownerRepoSchema,
    ...issueNumberSchema,
    label: z.string().min(1),
  },
  async ({ owner, repo, issue_number, label }) =>
    githubRequest(
      "DELETE",
      repoPath(owner, repo, `/issues/${issue_number}/labels/${encodeURIComponent(label)}`),
    ),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
