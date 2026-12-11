import {
  InMemoryStorageAdapter,
  type ConversationQueryOptionsV2 as ConversationQueryOptions,
  type ConversationV2 as Conversation,
  type CreateConversationInputV2 as CreateConversationInput,
  type GetMessagesOptions,
  type StorageAdapter,
  type WorkflowStateEntry,
  type WorkingMemoryScope,
} from '@voltagent/core';
import type { UIMessage } from 'ai';
import type { AgentSessionMessage, AgentSessionMessageInput, EntryResponse, MindClient } from './client.js';
import { clientResolver, type MindConfig } from './tools.js';

type Ctx = Parameters<StorageAdapter['addMessage']>[3];
type StepRecord = Parameters<NonNullable<StorageAdapter['saveConversationSteps']>>[0][number];
type StepOptions = Parameters<NonNullable<StorageAdapter['getConversationSteps']>>[2];
type WorkflowRunQuery = Parameters<StorageAdapter['queryWorkflowRuns']>[0];
type StoredMessage = UIMessage<{ createdAt: Date }>;

export interface MindStorageAdapterOptions extends MindConfig {
  /**
   * Fast local store for conversations, messages, steps and workflow state.
   * MIND is written through to and read back from on a cold start, so the default
   * `InMemoryStorageAdapter` is enough for most apps. Pass LibSQL or Postgres if you
   * also want VoltAgent's conversation listing to survive restarts.
   */
  cache?: StorageAdapter;
  /** Mirror conversations into MIND agent sessions (MIND Chat → Agents). Default true. */
  mirrorConversations?: boolean;
  /** Store working memory in MIND entries so it follows the user across processes. Default true. */
  workingMemory?: boolean;
  /** MIND session source key. Default `voltagent`. */
  sourceKey?: string;
  /** Agent name shown on the session in MIND. Default `VoltAgent`. */
  agent?: string;
  /** Tags on mirrored sessions and working-memory entries. Default `['voltagent']`. */
  tags?: string[];
  /**
   * Throw when a MIND write or read fails. Default false: the cache keeps the agent running,
   * the failed write is queued for retry, and the error goes to `onError`. In strict mode
   * nothing is queued: the error is thrown to the caller, which owns the retry.
   */
  strict?: boolean;
  /**
   * Called with every MIND error that is not thrown. Default `console.warn`. This is an
   * adapter option, separate from the agent's `hooks.onError`.
   */
  onError?: (error: unknown, operation: string) => void;
  /**
   * Most queued log events kept per conversation while MIND is unreachable. Older events are
   * dropped first and reported to `onError`. Default 1000.
   */
  maxPendingPerConversation?: number;
}

type LogItem = { event: LogEvent; role?: AgentSessionMessageInput['role']; text: string };

/** Event kinds written into the MIND session log (in `meta.voltagent`). */
type LogEvent =
  | { kind: 'conversation'; conversation: Conversation }
  | { kind: 'message'; userId: string; message: StoredMessage | UIMessage; createdAt: string }
  | { kind: 'delete'; userId: string; ids: string[] }
  | { kind: 'clear'; userId: string }
  | { kind: 'conversation_deleted' };

export const WORKING_MEMORY_TAG = 'voltagent-working-memory';
const META_KEY = 'voltagent';
const PAGE = 200;

/** Plain text of a UI message, for the readable transcript in MIND. */
export function uiMessageText(message: Pick<UIMessage, 'parts'> & { content?: unknown }): string {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts
    .map(p => {
      if (p?.type === 'text' || p?.type === 'reasoning') return (p as { text?: string }).text ?? '';
      if (typeof p?.type === 'string' && p.type.startsWith('tool-')) return `[${p.type.slice(5)} tool]`;
      if (p?.type === 'dynamic-tool') return `[${(p as { toolName?: string }).toolName ?? 'tool'} tool]`;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
  if (text) return text;
  return typeof message?.content === 'string' ? message.content : '';
}

export function workingMemoryTitle(scope: WorkingMemoryScope, ids: { userId?: string; conversationId?: string }) {
  if (scope === 'user') {
    if (!ids.userId) throw new Error('userId is required for user-scoped working memory');
    return `VoltAgent working memory for user ${ids.userId}`;
  }
  if (!ids.conversationId) throw new Error('conversationId is required for conversation-scoped working memory');
  return `VoltAgent working memory for conversation ${ids.conversationId}`;
}

/** Rebuild a conversation from its MIND session log (oldest first). */
export function replayLog(messages: AgentSessionMessage[]): {
  conversation: Conversation | null;
  deleted: boolean;
  byUser: Map<string, Array<{ message: UIMessage; createdAt: string }>>;
} {
  let conversation: Conversation | null = null;
  let deleted = false;
  const byUser = new Map<string, Array<{ message: UIMessage; createdAt: string }>>();
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  for (const m of sorted) {
    const ev = m?.meta?.[META_KEY] as LogEvent | undefined;
    if (!ev || typeof ev !== 'object' || !('kind' in ev)) continue;
    switch (ev.kind) {
      case 'conversation':
        conversation = ev.conversation;
        deleted = false;
        break;
      case 'conversation_deleted':
        conversation = null;
        deleted = true;
        byUser.clear();
        break;
      case 'clear':
        byUser.delete(ev.userId);
        break;
      case 'delete': {
        const list = byUser.get(ev.userId);
        if (list) {
          const drop = new Set(ev.ids);
          byUser.set(
            ev.userId,
            list.filter(x => !drop.has(x.message.id)),
          );
        }
        break;
      }
      case 'message': {
        const list = byUser.get(ev.userId) ?? [];
        const { createdAt: _c, ...msg } = ev.message as StoredMessage & { createdAt?: unknown };
        const i = list.findIndex(x => x.message.id === msg.id);
        const entry = { message: msg as UIMessage, createdAt: ev.createdAt };
        if (i >= 0) list[i] = { ...entry, createdAt: list[i].createdAt };
        else list.push(entry);
        byUser.set(ev.userId, list);
        break;
      }
    }
  }
  return { conversation, deleted, byUser };
}

/**
 * VoltAgent `StorageAdapter` backed by MIND (https://m-i-n-d.ai).
 *
 * - Conversations and messages are written through to a MIND agent session per conversation,
 *   as an append-only log, so they show up in MIND Chat → Agents and survive restarts: on a
 *   cold start the conversation is replayed from MIND into the local cache.
 * - Working memory (conversation or user scope) is stored as a private MIND entry, so a
 *   user's working memory follows them across processes and machines.
 * - Steps and workflow state stay in the local cache.
 *
 * Use with `new Memory({ storage: new MindStorageAdapter() })`.
 */
export class MindStorageAdapter implements StorageAdapter {
  readonly cache: StorageAdapter;
  private readonly opts: MindStorageAdapterOptions;
  private readonly getClient: ReturnType<typeof clientResolver>;
  private readonly sessions = new Map<string, Promise<string>>();
  private readonly hydrated = new Map<string, Promise<void>>();
  private readonly mirrored = new Map<string, string>();
  private readonly wmIds = new Map<string, string[]>();
  /** Log events whose MIND write failed, per conversation, in order. Retried on the next write or `flush()`. */
  private readonly pendingLog = new Map<string, { items: LogItem[]; title?: string }>();
  private readonly logChain = new Map<string, Promise<void>>();
  /** Working-memory writes that failed, by entry title. Retried on the next write or `flush()`. */
  private readonly pendingWm = new Map<string, { content: string; tags: string[]; seq: number }>();
  /** Working-memory writes per entry title run one at a time, in call order. */
  private readonly wmChain = new Map<string, Promise<void>>();
  /** Version of the newest working memory per title that reached MIND (or was deleted). */
  private readonly wmDone = new Map<string, number>();
  private wmSeq = 0;

  constructor(options: MindStorageAdapterOptions = {}) {
    this.opts = options;
    this.cache = options.cache ?? new InMemoryStorageAdapter();
    this.getClient = clientResolver(options);
  }

  private get client(): MindClient {
    return this.getClient();
  }

  private get mirror(): boolean {
    return this.opts.mirrorConversations !== false;
  }

  private fail(error: unknown, operation: string): void {
    if (this.opts.strict) throw error;
    (this.opts.onError ?? ((e, op) => console.warn(`[@astramindapp/voltagent] ${op} failed:`, e)))(error, operation);
  }

  // ─── MIND session log ─────────────────────────────────────────────

  /** MIND session id for a conversation (opened once, idempotent on the server). */
  sessionFor(conversationId: string, title?: string): Promise<string> {
    let p = this.sessions.get(conversationId);
    if (!p) {
      p = this.client
        .openSession({
          source_key: this.opts.sourceKey ?? 'voltagent',
          external_session_id: `voltagent:${conversationId}`,
          runtime: 'voltagent',
          agent: this.opts.agent ?? 'VoltAgent',
          title: title || `VoltAgent conversation ${conversationId}`,
          tags: this.opts.tags ?? ['voltagent'],
        })
        .then(r => r.session_id);
      this.sessions.set(conversationId, p);
      p.catch(() => this.sessions.delete(conversationId));
    }
    return p;
  }

  /** Run `task` after every earlier task with the same key, so a retry never races a new write. */
  private serial(chains: Map<string, Promise<void>>, key: string, task: () => Promise<void>): Promise<void> {
    const prev = chains.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined);
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return next;
  }

  /** Writes to one conversation's MIND log run one at a time, so a retry never races a new write. */
  private log(conversationId: string, entries: LogItem[], title?: string): Promise<void> {
    return this.serial(this.logChain, conversationId, () => this.writeLog(conversationId, entries, title));
  }

  private async writeLog(conversationId: string, entries: LogItem[], title?: string) {
    if (!this.mirror) return;
    const queued = this.pendingLog.get(conversationId);
    if (!entries.length && !queued) return;
    // Failed writes from earlier calls go first, so the MIND log keeps its order.
    const items = [...(queued?.items ?? []), ...entries];
    const useTitle = title ?? queued?.title;
    try {
      const sid = await this.sessionFor(conversationId, useTitle);
      await this.client.appendSession(
        sid,
        items.map(e => ({ role: e.role ?? 'system', content: e.text || '(empty)', meta: { [META_KEY]: e.event } })),
        useTitle,
      );
      this.pendingLog.delete(conversationId);
    } catch (e) {
      if (!this.opts.strict) {
        const max = Math.max(1, this.opts.maxPendingPerConversation ?? 1000);
        const dropped = items.length > max ? items.length - max : 0;
        this.pendingLog.set(conversationId, { items: items.slice(dropped), ...(useTitle ? { title: useTitle } : {}) });
        if (dropped) this.fail(new Error(`dropped ${dropped} queued event(s) for conversation ${conversationId}`), 'queue MIND writes');
      }
      this.fail(e, 'mirror to MIND');
    }
  }

  /** Number of MIND writes waiting for retry (log events plus working-memory writes). */
  get pendingWrites(): number {
    let n = this.pendingWm.size;
    for (const q of this.pendingLog.values()) n += q.items.length;
    return n;
  }

  /**
   * Retry every MIND write that failed while MIND was unreachable. Writes are also retried
   * automatically on the next write to the same conversation or working memory. Call this
   * before shutdown: queued writes live in process memory and are lost if the process exits.
   * Resolves to the number of writes still pending.
   */
  async flush(): Promise<number> {
    // Let writes already in flight settle first: one that fails now enters the queue and is retried below.
    await Promise.all([...this.logChain.values(), ...this.wmChain.values()]);
    for (const id of [...this.pendingLog.keys()]) await this.log(id, []);
    for (const title of [...this.pendingWm.keys()]) await this.retryWorkingMemory(title);
    return this.pendingWrites;
  }

  /** Read every log message of a conversation's MIND session, oldest first. */
  async readLog(conversationId: string, title?: string): Promise<AgentSessionMessage[]> {
    const sid = await this.sessionFor(conversationId, title);
    const all: AgentSessionMessage[] = [];
    let before: number | undefined;
    for (let i = 0; i < 1000; i++) {
      const page = await this.client.getSession(sid, { limit: PAGE, ...(before ? { before_seq: before } : {}) });
      const msgs = page?.messages ?? [];
      all.push(...msgs);
      if (!page?.has_more_before || !msgs.length) break;
      before = Math.min(...msgs.map(m => m.seq));
    }
    return all.sort((a, b) => a.seq - b.seq);
  }

  /** Load a conversation from MIND into the cache if the cache does not have it. */
  private hydrate(conversationId: string, title?: string): Promise<void> {
    if (!this.mirror) return Promise.resolve();
    let p = this.hydrated.get(conversationId);
    if (!p) {
      p = (async () => {
        if (await this.cache.getConversation(conversationId)) return;
        let log: AgentSessionMessage[];
        try {
          log = await this.readLog(conversationId, title);
        } catch (e) {
          this.hydrated.delete(conversationId);
          this.fail(e, 'load conversation from MIND');
          return;
        }
        const { conversation, deleted, byUser } = replayLog(log);
        if (deleted || !conversation) return;
        if (!(await this.cache.getConversation(conversationId))) {
          const { createdAt: _a, updatedAt: _b, ...input } = conversation;
          await this.cache.createConversation(input);
        }
        for (const [userId, list] of byUser) {
          if (!list.length) continue;
          await this.cache.addMessages(
            list.map(x => x.message),
            userId,
            conversationId,
          );
          for (const x of list) this.mirrored.set(`${conversationId}:${x.message.id}`, uiMessageText(x.message));
        }
      })();
      this.hydrated.set(conversationId, p);
    }
    return p;
  }

  // ─── Messages ─────────────────────────────────────────────────────

  async addMessage(message: UIMessage, userId: string, conversationId: string, context?: Ctx): Promise<void> {
    await this.addMessages([message], userId, conversationId, context);
  }

  async addMessages(messages: UIMessage[], userId: string, conversationId: string, context?: Ctx): Promise<void> {
    await this.hydrate(conversationId);
    await this.cache.addMessages(messages, userId, conversationId, context);
    const now = new Date().toISOString();
    const entries = [];
    const previous = new Map<string, string | undefined>();
    for (const message of messages) {
      const text = uiMessageText(message);
      const key = `${conversationId}:${message.id}`;
      // Streaming saves the same message id several times; only log real changes.
      if (this.mirrored.get(key) === text && text) continue;
      if (!previous.has(key)) previous.set(key, this.mirrored.get(key));
      this.mirrored.set(key, text);
      const role: AgentSessionMessageInput['role'] =
        message.role === 'user' || message.role === 'assistant' ? message.role : 'system';
      entries.push({ event: { kind: 'message', userId, message, createdAt: now } as LogEvent, role, text });
    }
    try {
      await this.log(conversationId, entries);
    } catch (e) {
      // Strict mode: nothing was queued, so forget these messages were sent and let a retry send them.
      for (const [key, text] of previous) {
        if (text === undefined) this.mirrored.delete(key);
        else this.mirrored.set(key, text);
      }
      throw e;
    }
  }

  async getMessages(userId: string, conversationId: string, options?: GetMessagesOptions, context?: Ctx): Promise<StoredMessage[]> {
    await this.hydrate(conversationId);
    return this.cache.getMessages(userId, conversationId, options, context);
  }

  async clearMessages(userId: string, conversationId?: string, context?: Ctx): Promise<void> {
    if (conversationId) await this.hydrate(conversationId);
    const targets = conversationId
      ? [conversationId]
      : (await this.cache.getConversationsByUserId(userId)).map(c => c.id);
    await this.cache.clearMessages(userId, conversationId, context);
    for (const id of targets) {
      for (const k of [...this.mirrored.keys()]) if (k.startsWith(`${id}:`)) this.mirrored.delete(k);
      await this.log(id, [{ event: { kind: 'clear', userId }, text: 'Messages cleared' }]);
    }
  }

  async deleteMessages(messageIds: string[], userId: string, conversationId: string, context?: Ctx): Promise<void> {
    await this.hydrate(conversationId);
    await this.cache.deleteMessages(messageIds, userId, conversationId, context);
    for (const id of messageIds) this.mirrored.delete(`${conversationId}:${id}`);
    await this.log(conversationId, [
      { event: { kind: 'delete', userId, ids: messageIds }, text: `Deleted ${messageIds.length} message(s)` },
    ]);
  }

  // ─── Conversations ────────────────────────────────────────────────

  async createConversation(input: CreateConversationInput): Promise<Conversation> {
    await this.hydrate(input.id, input.title || undefined);
    const conv = await this.cache.createConversation(input);
    await this.log(conv.id, [{ event: { kind: 'conversation', conversation: conv }, text: `Conversation started: ${conv.title}` }], conv.title || undefined);
    return conv;
  }

  async getConversation(id: string): Promise<Conversation | null> {
    await this.hydrate(id);
    return this.cache.getConversation(id);
  }

  getConversations(resourceId: string): Promise<Conversation[]> {
    return this.cache.getConversations(resourceId);
  }

  getConversationsByUserId(userId: string, options?: Omit<ConversationQueryOptions, 'userId'>): Promise<Conversation[]> {
    return this.cache.getConversationsByUserId(userId, options);
  }

  queryConversations(options: ConversationQueryOptions): Promise<Conversation[]> {
    return this.cache.queryConversations(options);
  }

  countConversations(options: ConversationQueryOptions): Promise<number> {
    return this.cache.countConversations(options);
  }

  async updateConversation(
    id: string,
    updates: Partial<Omit<Conversation, 'id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<Conversation> {
    await this.hydrate(id);
    const conv = await this.cache.updateConversation(id, updates);
    await this.log(id, [{ event: { kind: 'conversation', conversation: conv }, text: `Conversation updated: ${conv.title}` }], conv.title || undefined);
    return conv;
  }

  async deleteConversation(id: string): Promise<void> {
    await this.hydrate(id);
    await this.cache.deleteConversation(id);
    for (const k of [...this.mirrored.keys()]) if (k.startsWith(`${id}:`)) this.mirrored.delete(k);
    if (!this.mirror) return;
    await this.log(id, [{ event: { kind: 'conversation_deleted' }, text: 'Conversation deleted' }]);
    try {
      const sid = await this.sessionFor(id);
      const closed = await this.client.closeSession(sid, 'Conversation deleted in VoltAgent.');
      // Closing files the transcript as a MIND document; the conversation was deleted, so remove it.
      if (closed?.mirror_doc_id) await this.client.deleteDocument(closed.mirror_doc_id);
    } catch (e) {
      this.fail(e, 'close MIND session');
    }
    this.hydrated.set(id, Promise.resolve());
  }

  // ─── Steps (local cache) ──────────────────────────────────────────

  async saveConversationSteps(steps: StepRecord[]): Promise<void> {
    await this.cache.saveConversationSteps?.(steps);
  }

  async getConversationSteps(userId: string, conversationId: string, options?: StepOptions): Promise<StepRecord[]> {
    return (await this.cache.getConversationSteps?.(userId, conversationId, options)) ?? [];
  }

  // ─── Working memory (MIND entries) ────────────────────────────────

  private async findWorkingMemory(title: string): Promise<EntryResponse[]> {
    const res = await this.client.searchEntries(title, 20);
    const found = (res?.entries ?? []).filter(e => e?.title === title && (e.entry_id ?? e.id));
    const known = this.wmIds.get(title) ?? [];
    const ids = new Set(found.map(e => (e.entry_id ?? e.id) as string));
    for (const id of known) if (!ids.has(id)) found.push({ entry_id: id, title });
    return found.sort((a, b) => String(b.created_at ?? '9').localeCompare(String(a.created_at ?? '9')));
  }

  async getWorkingMemory(params: { conversationId?: string; userId?: string; scope: WorkingMemoryScope }): Promise<string | null> {
    if (this.opts.workingMemory === false) return this.cache.getWorkingMemory(params);
    const title = workingMemoryTitle(params.scope, params);
    const pending = this.pendingWm.get(title);
    if (pending) {
      // The newest version never reached MIND; retry it and serve the local copy meanwhile.
      await this.retryWorkingMemory(title);
      return this.pendingWm.get(title)?.content ?? pending.content;
    }
    try {
      for (const e of await this.findWorkingMemory(title)) {
        const id = (e.entry_id ?? e.id) as string;
        try {
          const full = await this.client.getEntry(id);
          if (typeof full?.content === 'string') {
            this.wmIds.set(title, [id]);
            return full.content;
          }
        } catch {
          // deleted between search and read; try the next one
        }
      }
      return null;
    } catch (e) {
      this.fail(e, 'read working memory from MIND');
      return this.cache.getWorkingMemory(params);
    }
  }

  async setWorkingMemory(params: { conversationId?: string; userId?: string; content: string; scope: WorkingMemoryScope }): Promise<void> {
    if (this.opts.workingMemory === false) return this.cache.setWorkingMemory(params);
    const title = workingMemoryTitle(params.scope, params);
    await this.cache.setWorkingMemory(params);
    const tags = [...new Set([...(this.opts.tags ?? ['voltagent']), WORKING_MEMORY_TAG])];
    const seq = ++this.wmSeq;
    await this.serial(this.wmChain, title, () => this.writeWorkingMemory(title, params.content, tags, seq));
  }

  /** Retry the queued working-memory version for `title`, if one is still queued when its turn comes. */
  private retryWorkingMemory(title: string): Promise<void> {
    return this.serial(this.wmChain, title, async () => {
      const p = this.pendingWm.get(title);
      if (p) await this.writeWorkingMemory(title, p.content, p.tags, p.seq);
    });
  }

  /**
   * Write working-memory version `seq` to MIND. On failure it is queued, unless a newer version
   * is already queued or has reached MIND, so an old version never overwrites a newer one.
   */
  private async writeWorkingMemory(title: string, content: string, tags: string[], seq: number): Promise<void> {
    if ((this.wmDone.get(title) ?? 0) > seq) return;
    let newId: string;
    try {
      const old = await this.findWorkingMemory(title).catch(() => [] as EntryResponse[]);
      // MIND entries are immutable over the API: write the new version, then remove the old ones.
      const created = await this.client.createEntry({ title, content, tags });
      newId = (created?.entry_id ?? created?.id) as string;
      this.wmIds.set(title, newId ? [newId] : []);
      this.wmDone.set(title, Math.max(seq, this.wmDone.get(title) ?? 0));
      // This version supersedes any older queued one.
      if ((this.pendingWm.get(title)?.seq ?? Infinity) <= seq) this.pendingWm.delete(title);
      for (const e of old) {
        const id = (e.entry_id ?? e.id) as string;
        if (id && id !== newId) await this.client.deleteEntry(id).catch(err => this.fail(err, 'delete old working memory'));
      }
    } catch (e) {
      const queued = this.pendingWm.get(title);
      if (!this.opts.strict && seq > (this.wmDone.get(title) ?? 0) && (!queued || queued.seq <= seq)) {
        this.pendingWm.set(title, { content, tags, seq });
      }
      this.fail(e, 'write working memory to MIND');
    }
  }

  async deleteWorkingMemory(params: { conversationId?: string; userId?: string; scope: WorkingMemoryScope }): Promise<void> {
    await this.cache.deleteWorkingMemory(params);
    if (this.opts.workingMemory === false) return;
    const title = workingMemoryTitle(params.scope, params);
    // Nothing written before the delete may reach MIND after it.
    this.pendingWm.delete(title);
    this.wmDone.set(title, ++this.wmSeq);
    await this.serial(this.wmChain, title, async () => {
      let found: EntryResponse[];
      try {
        found = await this.findWorkingMemory(title);
      } catch (e) {
        this.fail(e, 'delete working memory');
        return;
      }
      for (const e of found) await this.client.deleteEntry((e.entry_id ?? e.id) as string).catch(err => this.fail(err, 'delete working memory'));
      this.wmIds.delete(title);
    });
  }

  // ─── Workflow state (local cache) ─────────────────────────────────

  getWorkflowState(executionId: string): Promise<WorkflowStateEntry | null> {
    return this.cache.getWorkflowState(executionId);
  }

  queryWorkflowRuns(query: WorkflowRunQuery): Promise<WorkflowStateEntry[]> {
    return this.cache.queryWorkflowRuns(query);
  }

  setWorkflowState(executionId: string, state: WorkflowStateEntry): Promise<void> {
    return this.cache.setWorkflowState(executionId, state);
  }

  updateWorkflowState(executionId: string, updates: Partial<WorkflowStateEntry>): Promise<void> {
    return this.cache.updateWorkflowState(executionId, updates);
  }

  getSuspendedWorkflowStates(workflowId: string): Promise<WorkflowStateEntry[]> {
    return this.cache.getSuspendedWorkflowStates(workflowId);
  }
}
