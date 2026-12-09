/**
 * Minimal client for the MIND Developer REST API (https://m-i-n-d.ai/developer).
 * Shared with @astramindapp/ai-sdk, mastra, openai-agents and langchain (github.com/theastraway).
 * Endpoint shapes follow the official MIND MCP server (github.com/theastraway/MIND_mcp).
 */

export const DEFAULT_BASE_URL = 'https://m-i-n-d.ai';

export interface MindClientOptions {
  /** MIND API key (starts with `mind_`). Create one at m-i-n-d.ai → Settings → Developer → API Keys. */
  apiKey: string;
  /** Base URL of the MIND API. Defaults to https://m-i-n-d.ai. */
  baseUrl?: string;
  /** Custom fetch implementation (for tests, proxies or edge runtimes). */
  fetch?: typeof globalThis.fetch;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
}

export type QueryMode = 'mix' | 'hybrid' | 'global' | 'local' | 'naive';

export interface QueryRequest {
  query: string;
  mode?: QueryMode;
  retrieve_only?: boolean;
  max_context_tokens?: number;
}

export interface QueryResponse {
  response: string;
  sources?: string[] | null;
  [key: string]: unknown;
}

export type ContextSectionName = 'soul' | 'user' | 'rules' | 'priorities' | 'recent';

export interface ContextRequest {
  sections?: ContextSectionName[];
  for_task?: string;
  max_tokens?: number;
}

export interface ContextResponse {
  sections: Array<{
    section: string;
    status: string;
    items: Array<{ text: string; date?: string | null; source?: string | null }>;
    omitted_count?: number;
    error?: string | null;
  }>;
  [key: string]: unknown;
}

export interface EntryCreateRequest {
  content: string;
  title?: string;
  tags?: string[];
  folder?: string;
}

export interface EntryResponse {
  id?: string;
  entry_id?: string;
  title?: string;
  content?: string | null;
  tags?: string[] | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface AgentSessionOpenRequest {
  source_key: string;
  external_session_id: string;
  runtime?: string;
  title?: string;
  agent?: string | { key: string; label?: string };
  tags?: string[];
}

export interface AgentSessionOpenResponse {
  session_id: string;
  resumed?: boolean;
  status?: string;
  [key: string]: unknown;
}

export interface AgentSessionMessageInput {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  meta?: Record<string, unknown>;
}

export interface AgentSessionMessage {
  seq: number;
  role: string;
  content: string;
  meta?: Record<string, unknown> | null;
  created_at?: string;
  [key: string]: unknown;
}

export interface AgentSessionResponse {
  session_id: string;
  status?: string;
  title?: string;
  messages: AgentSessionMessage[];
  has_more_before?: boolean;
  [key: string]: unknown;
}

export interface TodoListParams {
  workspace_id?: string;
  project_id?: string;
  status?: string;
  q?: string;
  limit?: number;
}

export interface TodoCreateRequest {
  project_id: string;
  title: string;
  description?: string;
  notes?: string;
  priority?: string;
  due_date?: string;
}

export class MindApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`MIND API error ${status}: ${body.slice(0, 500)}`);
    this.name = 'MindApiError';
  }
}

export class MindClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly headers: Record<string, string>;

  constructor(options: MindClientOptions) {
    if (!options?.apiKey) {
      throw new Error('MIND apiKey is required. Create one at https://m-i-n-d.ai/developer');
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.headers = options.headers ?? {};
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string | number | boolean | undefined | null>,
  ): Promise<T> {
    let url = `${this.baseUrl}${path}`;
    if (params) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        qs.set(k, String(v));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        ...this.headers,
        'X-API-Key': this.apiKey,
        'Content-Type': 'application/json',
        'User-Agent': '@astramindapp/voltagent',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new MindApiError(res.status, text);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  /** POST /developer/v1/query — search the knowledge graph. */
  query(req: QueryRequest): Promise<QueryResponse> {
    return this.request('POST', '/developer/v1/query', req);
  }

  /** POST /developer/v1/context — dated, sourced session context. */
  context(req: ContextRequest = {}): Promise<ContextResponse> {
    return this.request('POST', '/developer/v1/context', req);
  }

  /** POST /developer/v1/entries — store a private entry (what mind_remember type=entry does). */
  createEntry(req: EntryCreateRequest): Promise<EntryResponse> {
    return this.request('POST', '/developer/v1/entries', req);
  }

  /** DELETE /developer/v1/entries/{id} */
  deleteEntry(id: string): Promise<unknown> {
    return this.request('DELETE', `/developer/v1/entries/${encodeURIComponent(id)}`);
  }

  /** GET /developer/v1/workspaces */
  listWorkspaces(): Promise<{ workspaces: Array<{ workspace_id: string; name: string }> }> {
    return this.request('GET', '/developer/v1/workspaces');
  }

  /** GET /developer/v1/workspaces/{id}/projects */
  listProjects(
    workspaceId: string,
  ): Promise<{ projects: Array<Record<string, unknown>>; workspace_id: string }> {
    return this.request('GET', `/developer/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`);
  }

  /** GET /developer/v1/todos */
  listTodos(params: TodoListParams = {}): Promise<{ todos: Array<Record<string, unknown>>; total?: number }> {
    return this.request('GET', '/developer/v1/todos', undefined, { ...params });
  }

  /** POST /developer/v1/todos */
  createTodo(req: TodoCreateRequest): Promise<Record<string, unknown>> {
    return this.request('POST', '/developer/v1/todos', req);
  }

  /** DELETE /developer/v1/todos/{id} */
  deleteTodo(id: string): Promise<unknown> {
    return this.request('DELETE', `/developer/v1/todos/${encodeURIComponent(id)}`);
  }

  /** GET /developer/v1/entries/{id} */
  getEntry(id: string): Promise<EntryResponse> {
    return this.request('GET', `/developer/v1/entries/${encodeURIComponent(id)}`);
  }

  /** GET /developer/v1/entries/search?q= — title/content search over private entries (content is omitted). */
  searchEntries(q: string, limit = 20): Promise<{ entries: EntryResponse[]; total?: number }> {
    return this.request('GET', '/developer/v1/entries/search', undefined, { q, limit });
  }

  /** POST /developer/v1/agent-sessions/open — idempotent on (source_key, external_session_id). */
  openSession(req: AgentSessionOpenRequest): Promise<AgentSessionOpenResponse> {
    return this.request('POST', '/developer/v1/agent-sessions/open', req);
  }

  /** POST /developer/v1/agent-sessions/{id}/append */
  appendSession(sessionId: string, messages: AgentSessionMessageInput[], title?: string): Promise<unknown> {
    return this.request('POST', `/developer/v1/agent-sessions/${encodeURIComponent(sessionId)}/append`, {
      messages,
      ...(title ? { title } : {}),
    });
  }

  /** GET /developer/v1/agent-sessions/{id} — newest `limit` messages before `before_seq`. */
  getSession(sessionId: string, params: { limit?: number; before_seq?: number } = {}): Promise<AgentSessionResponse> {
    return this.request('GET', `/developer/v1/agent-sessions/${encodeURIComponent(sessionId)}`, undefined, {
      ...params,
    });
  }

  /** POST /developer/v1/agent-sessions/{id}/close */
  closeSession(sessionId: string, summary?: string): Promise<{ ok?: boolean; mirror_doc_id?: string | null }> {
    return this.request('POST', `/developer/v1/agent-sessions/${encodeURIComponent(sessionId)}/close`, {
      status: 'ended',
      ...(summary ? { summary } : {}),
    });
  }

  /** DELETE /developer/v1/documents/{id} */
  deleteDocument(id: string): Promise<unknown> {
    return this.request('DELETE', `/developer/v1/documents/${encodeURIComponent(id)}`);
  }
}
