import { describe, expect, it, vi } from 'vitest';
import { InMemoryStorageAdapter, Memory, type StorageAdapter } from '@voltagent/core';
import type { UIMessage } from 'ai';
import {
  MindApiError,
  MindClient,
  MindRetriever,
  MindStorageAdapter,
  mindTools,
  queryFromInput,
  renderContext,
  replayLog,
  uiMessageText,
  workingMemoryTitle,
} from '../src/index.js';

type Call = { method: string; path: string; params: URLSearchParams; headers: Record<string, string>; body: any };

/** Stateful fake of the MIND /developer/v1 endpoints this package uses. */
function fakeMind() {
  const calls: Call[] = [];
  const sessions = new Map<string, { id: string; ext: string; status: string; messages: any[] }>();
  const entries = new Map<string, { entry_id: string; title: string; content: string; tags: string[]; created_at: string }>();
  let n = 0;
  let clock = Date.parse('2026-12-09T00:00:00Z');
  let queryResponse = 'Document Chunks:\n{"content": "The user prefers Neovim."}';
  let fail = false;

  const json = (status: number, body: unknown) => new Response(body === undefined ? '' : JSON.stringify(body), { status });

  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: u.pathname,
      params: u.searchParams,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    if (fail) return json(500, { detail: 'boom' });
    const p = call.path.replace('/developer/v1', '');
    let m: RegExpMatchArray | null;

    if (call.method === 'POST' && p === '/query') return json(200, { response: queryResponse, sources: [] });
    if (call.method === 'POST' && p === '/context')
      return json(200, { sections: [{ section: 'user', items: [{ text: 'Anthony builds MIND', date: '2026-12-01' }] }] });

    if (call.method === 'POST' && p === '/entries') {
      const id = `e${++n}`;
      clock += 1000;
      entries.set(id, { entry_id: id, title: call.body.title, content: call.body.content, tags: call.body.tags ?? [], created_at: new Date(clock).toISOString() });
      return json(201, { entry_id: id, title: call.body.title });
    }
    if (call.method === 'GET' && p === '/entries/search') {
      const q = call.params.get('q') ?? '';
      const found = [...entries.values()].filter(e => e.title.includes(q) || e.content.includes(q));
      return json(200, { entries: found.map(e => ({ ...e, content: null })), total: found.length });
    }
    if ((m = p.match(/^\/entries\/([^/]+)$/))) {
      const e = entries.get(decodeURIComponent(m[1]));
      if (!e) return json(404, { detail: 'not found' });
      if (call.method === 'GET') return json(200, e);
      if (call.method === 'DELETE') {
        entries.delete(e.entry_id);
        return json(200, { status: 'deleted' });
      }
    }

    if (call.method === 'POST' && p === '/agent-sessions/open') {
      const ext = call.body.external_session_id;
      const existing = [...sessions.values()].find(s => s.ext === ext);
      if (existing) {
        existing.status = 'active';
        return json(200, { session_id: existing.id, resumed: true });
      }
      const id = `s${++n}`;
      sessions.set(id, { id, ext, status: 'active', messages: [] });
      return json(200, { session_id: id, resumed: false });
    }
    if ((m = p.match(/^\/agent-sessions\/([^/]+)\/append$/))) {
      const s = sessions.get(m[1])!;
      for (const msg of call.body.messages) s.messages.push({ ...msg, seq: s.messages.length + 1 });
      return json(200, { seq_last: s.messages.length });
    }
    if ((m = p.match(/^\/agent-sessions\/([^/]+)\/close$/))) {
      sessions.get(m[1])!.status = call.body.status;
      return json(200, { mirror_doc_id: 'doc1' });
    }
    if ((m = p.match(/^\/documents\/([^/]+)$/)) && call.method === 'DELETE') return json(200, { status: 'deleted' });
    if ((m = p.match(/^\/agent-sessions\/([^/]+)$/)) && call.method === 'GET') {
      const s = sessions.get(m[1])!;
      const limit = Number(call.params.get('limit') ?? 50);
      const before = call.params.get('before_seq');
      const pool = before ? s.messages.filter(x => x.seq < Number(before)) : s.messages;
      const page = pool.slice(-limit);
      return json(200, { session_id: s.id, status: s.status, messages: page, has_more_before: pool.length > page.length });
    }
    return json(404, { detail: `no route ${call.method} ${p}` });
  });

  return {
    fetch: fetchFn as unknown as typeof fetch,
    calls,
    sessions,
    entries,
    setQuery: (s: string) => (queryResponse = s),
    setFail: (v: boolean) => (fail = v),
  };
}

const msg = (id: string, role: 'user' | 'assistant', text: string): UIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text }],
});

function adapter(mind: ReturnType<typeof fakeMind>, extra: Record<string, unknown> = {}) {
  return new MindStorageAdapter({ apiKey: 'mind_test', fetch: mind.fetch, ...extra });
}

describe('MindClient', () => {
  it('sends the API key and user agent and raises MindApiError on failure', async () => {
    const mind = fakeMind();
    const client = new MindClient({ apiKey: 'mind_test', fetch: mind.fetch });
    await client.query({ query: 'x' });
    expect(mind.calls[0].headers['X-API-Key']).toBe('mind_test');
    expect(mind.calls[0].headers['User-Agent']).toBe('@astramindapp/voltagent');
    mind.setFail(true);
    await expect(client.query({ query: 'x' })).rejects.toBeInstanceOf(MindApiError);
  });

  it('requires an api key', () => {
    expect(() => new MindClient({ apiKey: '' })).toThrow(/apiKey is required/);
  });
});

describe('tools', () => {
  it('builds three VoltAgent tools with the documented names', () => {
    const tools = mindTools({ apiKey: 'mind_test' });
    expect(tools.map(t => t.name)).toEqual(['mind_remember', 'mind_query', 'mind_context']);
    for (const t of tools) expect(typeof t.execute).toBe('function');
  });

  it('mind_remember stores an entry with tags', async () => {
    const mind = fakeMind();
    const [remember] = mindTools({ apiKey: 'mind_test', fetch: mind.fetch, tags: ['voltagent', 'demo'] });
    const out: any = await remember.execute!({ content: 'Likes Neovim', title: 'Editor preference' } as any, {} as any);
    expect(out.stored).toBe(true);
    const post = mind.calls.find(c => c.method === 'POST' && c.path.endsWith('/entries'))!;
    expect(post.body).toMatchObject({ content: 'Likes Neovim', title: 'Editor preference' });
    expect(post.body.tags).toEqual(expect.arrayContaining(['voltagent', 'demo']));
  });

  it('mind_query asks for retrieve_only context', async () => {
    const mind = fakeMind();
    const [, query] = mindTools({ apiKey: 'mind_test', fetch: mind.fetch });
    const out: any = await query.execute!({ query: 'editor?' } as any, {} as any);
    expect(out.context).toContain('Neovim');
    expect(mind.calls[0].body).toMatchObject({ query: 'editor?', retrieve_only: true });
  });

  it('mind_context renders sections', async () => {
    const mind = fakeMind();
    const [, , context] = mindTools({ apiKey: 'mind_test', fetch: mind.fetch });
    const out: any = await context.execute!({ for_task: 'demo' } as any, {} as any);
    expect(out.context).toContain('## USER');
    expect(out.context).toContain('Anthony builds MIND [2026-12-01]');
  });

  it('uses a per-operation key from the operation context', async () => {
    const mind = fakeMind();
    vi.stubGlobal('fetch', mind.fetch);
    try {
      const [, query] = mindTools();
      const ctx = new Map<string, unknown>([['mindApiKey', 'mind_end_user']]);
      await query.execute!({ query: 'q' } as any, { context: ctx } as any);
      expect(mind.calls[0].headers['X-API-Key']).toBe('mind_end_user');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('explains a missing key', async () => {
    const old = process.env.MIND_API_KEY;
    delete process.env.MIND_API_KEY;
    try {
      const [, query] = mindTools();
      await expect(query.execute!({ query: 'q' } as any, {} as any)).rejects.toThrow(/MIND API key missing/);
    } finally {
      if (old) process.env.MIND_API_KEY = old;
    }
  });

  it('renderContext skips empty sections', () => {
    expect(renderContext({ sections: [{ section: 'soul', items: [] }, { section: 'rules', items: [{ text: 'be brief' }] }] })).toBe(
      '## RULES\n- be brief',
    );
  });
});

describe('MindRetriever', () => {
  it('queries with the last user message and wraps the result', async () => {
    const mind = fakeMind();
    const r = new MindRetriever({ apiKey: 'mind_test', fetch: mind.fetch });
    const out = await r.retrieve([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'text', text: 'what editor do I use?' }] },
    ] as any);
    expect(mind.calls[0].body.query).toBe('what editor do I use?');
    expect(out).toMatch(/^<mind_memory>/);
    expect(out).toContain('Neovim');
    expect(r.tool.name).toBe('search_mind');
  });

  it('fails open by default and can fail closed', async () => {
    const mind = fakeMind();
    mind.setFail(true);
    expect(await new MindRetriever({ apiKey: 'mind_test', fetch: mind.fetch }).retrieve('q')).toBe('');
    await expect(new MindRetriever({ apiKey: 'mind_test', fetch: mind.fetch, failOpen: false }).retrieve('q')).rejects.toBeInstanceOf(
      MindApiError,
    );
  });

  it('returns empty for empty input or empty results', async () => {
    const mind = fakeMind();
    mind.setQuery('   ');
    const r = new MindRetriever({ apiKey: 'mind_test', fetch: mind.fetch });
    expect(await r.retrieve('')).toBe('');
    expect(await r.retrieve('q')).toBe('');
    expect(queryFromInput('plain')).toBe('plain');
  });
});

describe('helpers', () => {
  it('uiMessageText joins text parts and labels tools', () => {
    expect(
      uiMessageText({
        parts: [
          { type: 'text', text: 'hi' },
          { type: 'tool-weather', toolCallId: '1', state: 'input-available', input: {} } as any,
          { type: 'step-start' } as any,
        ],
      }),
    ).toBe('hi\n[weather tool]');
  });

  it('workingMemoryTitle requires the right id', () => {
    expect(workingMemoryTitle('user', { userId: 'u1' })).toBe('VoltAgent working memory for user u1');
    expect(workingMemoryTitle('conversation', { conversationId: 'c1' })).toBe('VoltAgent working memory for conversation c1');
    expect(() => workingMemoryTitle('user', {})).toThrow(/userId/);
  });

  it('replayLog applies upserts, deletes, clears and conversation deletion in seq order', () => {
    const ev = (seq: number, e: any) => ({ seq, role: 'system', content: '', meta: { voltagent: e } });
    const conv = { id: 'c', resourceId: 'r', userId: 'u', title: 't', metadata: {}, createdAt: '', updatedAt: '' };
    const log = [
      ev(5, { kind: 'delete', userId: 'u', ids: ['m2'] }),
      ev(1, { kind: 'conversation', conversation: conv }),
      ev(2, { kind: 'message', userId: 'u', message: msg('m1', 'user', 'a'), createdAt: 'T1' }),
      ev(3, { kind: 'message', userId: 'u', message: msg('m2', 'assistant', 'b'), createdAt: 'T2' }),
      ev(4, { kind: 'message', userId: 'u', message: msg('m1', 'user', 'a2'), createdAt: 'T3' }),
      { seq: 6, role: 'user', content: 'not ours' },
    ] as any;
    const r = replayLog(log);
    expect(r.conversation?.id).toBe('c');
    const list = r.byUser.get('u')!;
    expect(list.map(x => x.message.id)).toEqual(['m1']);
    expect(uiMessageText(list[0].message)).toBe('a2');
    expect(list[0].createdAt).toBe('T1');

    const cleared = replayLog([...log, ev(7, { kind: 'clear', userId: 'u' })]);
    expect(cleared.byUser.get('u')).toBeUndefined();
    const gone = replayLog([...log, ev(8, { kind: 'conversation_deleted' })]);
    expect(gone.deleted).toBe(true);
    expect(gone.conversation).toBeNull();
  });
});

describe('MindStorageAdapter', () => {
  it('is a VoltAgent StorageAdapter usable by Memory', () => {
    const mind = fakeMind();
    const storage: StorageAdapter = adapter(mind);
    const memory = new Memory({ storage });
    expect(memory).toBeTruthy();
  });

  it('mirrors a conversation and its messages into one MIND agent session', async () => {
    const mind = fakeMind();
    const s = adapter(mind);
    await s.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'Support chat', metadata: {} });
    await s.addMessage(msg('m1', 'user', 'hello'), 'u1', 'c1');
    await s.addMessage(msg('m2', 'assistant', 'hi there'), 'u1', 'c1');
    // a streaming re-save with identical text is not logged again
    await s.addMessage(msg('m2', 'assistant', 'hi there'), 'u1', 'c1');

    const open = mind.calls.filter(c => c.path.endsWith('/agent-sessions/open'));
    expect(open).toHaveLength(1);
    expect(open[0].body).toMatchObject({
      source_key: 'voltagent',
      external_session_id: 'voltagent:c1',
      runtime: 'voltagent',
      title: 'Support chat',
    });
    const session = [...mind.sessions.values()][0];
    expect(session.messages.map(m => [m.role, m.content])).toEqual([
      ['system', 'Conversation started: Support chat'],
      ['user', 'hello'],
      ['assistant', 'hi there'],
    ]);
    expect(session.messages[1].meta.voltagent).toMatchObject({ kind: 'message', userId: 'u1' });

    const got = await s.getMessages('u1', 'c1');
    expect(got.map(m => m.id)).toEqual(['m1', 'm2']);
  });

  it('restores a conversation from MIND on a cold start', async () => {
    const mind = fakeMind();
    const a = adapter(mind);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: { plan: 'pro' } });
    await a.addMessages([msg('m1', 'user', 'one'), msg('m2', 'assistant', 'two'), msg('m3', 'user', 'three')], 'u1', 'c1');
    await a.deleteMessages(['m2'], 'u1', 'c1');
    await a.updateConversation('c1', { title: 'Renamed' });

    const b = adapter(mind); // new process, empty cache
    const conv = await b.getConversation('c1');
    expect(conv).toMatchObject({ id: 'c1', title: 'Renamed', userId: 'u1', metadata: { plan: 'pro' } });
    const msgs = await b.getMessages('u1', 'c1');
    expect(msgs.map(m => m.id)).toEqual(['m1', 'm3']);
    expect(await b.getMessages('u1', 'c1', { limit: 1 })).toHaveLength(1);

    // appending after hydration continues the same session without duplicating restored messages
    await b.addMessage(msg('m3', 'user', 'three'), 'u1', 'c1');
    await b.addMessage(msg('m4', 'assistant', 'four'), 'u1', 'c1');
    const session = [...mind.sessions.values()][0];
    expect(mind.sessions.size).toBe(1);
    expect(session.messages.at(-1).content).toBe('four');
    expect(session.messages.filter(m => m.content === 'three')).toHaveLength(1);
  });

  it('pages through long session logs', async () => {
    const mind = fakeMind();
    const a = adapter(mind);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    const many = Array.from({ length: 450 }, (_, i) => msg(`m${i}`, i % 2 ? 'assistant' : 'user', `t${i}`));
    await a.addMessages(many, 'u1', 'c1');
    const b = adapter(mind);
    expect(await b.getMessages('u1', 'c1')).toHaveLength(450);
    expect(mind.calls.filter(c => c.method === 'GET' && /agent-sessions\/s\d+$/.test(c.path)).length).toBeGreaterThanOrEqual(3);
  });

  it('clearMessages and deleteConversation are replayed and the session is closed', async () => {
    const mind = fakeMind();
    const a = adapter(mind);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    await a.addMessage(msg('m1', 'user', 'one'), 'u1', 'c1');
    await a.clearMessages('u1', 'c1');
    expect(await adapter(mind).getMessages('u1', 'c1')).toEqual([]);

    await a.deleteConversation('c1');
    expect([...mind.sessions.values()][0].status).toBe('ended');
    expect(mind.calls.some(c => c.method === 'DELETE' && c.path.endsWith('/documents/doc1'))).toBe(true);
    expect(await a.getConversation('c1')).toBeNull();
    expect(await adapter(mind).getConversation('c1')).toBeNull();
  });

  it('keeps working when MIND is down, and reports the error', async () => {
    const mind = fakeMind();
    const onError = vi.fn();
    const a = adapter(mind, { onError });
    mind.setFail(true);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    await a.addMessage(msg('m1', 'user', 'one'), 'u1', 'c1');
    expect((await a.getMessages('u1', 'c1')).map(m => m.id)).toEqual(['m1']);
    expect(onError).toHaveBeenCalled();
  });

  it('queues writes made while MIND is down and replays them in order when it is back', async () => {
    const mind = fakeMind();
    const onError = vi.fn();
    const a = adapter(mind, { onError });
    mind.setFail(true);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'Outage', metadata: {} });
    await a.addMessage(msg('m1', 'user', 'one'), 'u1', 'c1');
    await a.addMessage(msg('m2', 'assistant', 'two'), 'u1', 'c1');
    expect(a.pendingWrites).toBe(3);
    expect(onError.mock.calls.map(c => c[1])).toContain('mirror to MIND');

    mind.setFail(false);
    // the next write to the conversation carries the queued events first
    await a.addMessage(msg('m3', 'user', 'three'), 'u1', 'c1');
    expect(a.pendingWrites).toBe(0);
    const session = [...mind.sessions.values()][0];
    expect(session.messages.map(m => m.content)).toEqual(['Conversation started: Outage', 'one', 'two', 'three']);

    // and a cold start restores everything, including what was written during the outage
    const restored = await adapter(mind).getMessages('u1', 'c1');
    expect(restored.map(m => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('flush() retries queued writes and reports what is still pending', async () => {
    const mind = fakeMind();
    const a = adapter(mind, { onError: () => {} });
    mind.setFail(true);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    await a.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'offline notes' });
    expect(a.pendingWrites).toBe(2);
    expect(await a.flush()).toBe(2);
    // the newest working memory is served locally until it reaches MIND
    expect(await a.getWorkingMemory({ userId: 'u1', scope: 'user' })).toBe('offline notes');
    mind.setFail(false);
    expect(await a.flush()).toBe(0);
    expect([...mind.entries.values()].map(e => e.content)).toEqual(['offline notes']);
    expect([...mind.sessions.values()][0].messages).toHaveLength(1);
  });

  it('a newer working memory that reaches MIND drops an older queued one', async () => {
    const mind = fakeMind();
    const a = adapter(mind, { onError: () => {} });
    mind.setFail(true);
    await a.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'old' });
    expect(a.pendingWrites).toBe(1);
    mind.setFail(false);
    await a.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'new' });
    expect(a.pendingWrites).toBe(0);
    expect(await a.flush()).toBe(0);
    expect(await a.getWorkingMemory({ userId: 'u1', scope: 'user' })).toBe('new');
    expect([...mind.entries.values()].map(e => e.content)).toEqual(['new']);
  });

  it('an older working-memory write that fails after a newer one succeeds is not queued', async () => {
    const mind = fakeMind();
    // Hold the first entry write until the second has gone through, then fail it.
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let posts = 0;
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(url).endsWith('/entries') && ++posts === 1) {
        await held;
        return new Response(JSON.stringify({ detail: 'boom' }), { status: 500 });
      }
      return mind.fetch(url, init);
    }) as typeof fetch;
    const a = new MindStorageAdapter({ apiKey: 'mind_test', fetch: fetchFn, onError: () => {} });
    const first = a.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'old' });
    const second = a.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'new' });
    await new Promise(r => setTimeout(r, 20));
    release();
    await Promise.all([first, second]);
    expect(a.pendingWrites).toBe(0);
    expect(await a.flush()).toBe(0);
    expect(await a.getWorkingMemory({ userId: 'u1', scope: 'user' })).toBe('new');
    expect([...mind.entries.values()].map(e => e.content)).toEqual(['new']);
  });

  it('flush() waits for a write already in flight, so a late failure is reported', async () => {
    const mind = fakeMind();
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let hold = false;
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      if (hold && init?.method === 'POST' && /\/agent-sessions\/[^/]+\/append$/.test(String(url))) {
        hold = false;
        await held;
        return new Response(JSON.stringify({ detail: 'boom' }), { status: 500 });
      }
      return mind.fetch(url, init);
    }) as typeof fetch;
    const a = new MindStorageAdapter({ apiKey: 'mind_test', fetch: fetchFn, onError: () => {} });
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    hold = true;
    const write = a.addMessage(msg('m1', 'user', 'in flight'), 'u1', 'c1');
    await new Promise(r => setTimeout(r, 20));
    const flushed = a.flush();
    release();
    await write;
    // the in-flight write failed after flush() started; flush() waited for it and retried it
    expect(await flushed).toBe(0);
    expect(a.pendingWrites).toBe(0);
    expect([...mind.sessions.values()][0].messages.map(m => m.content)).toEqual(['Conversation started: T', 'in flight']);
  });

  it('strict mode: retrying a failed message write sends it again', async () => {
    const mind = fakeMind();
    const a = adapter(mind, { strict: true });
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    mind.setFail(true);
    await expect(a.addMessage(msg('m1', 'user', 'hello'), 'u1', 'c1')).rejects.toBeInstanceOf(MindApiError);
    expect(a.pendingWrites).toBe(0);
    mind.setFail(false);
    await a.addMessage(msg('m1', 'user', 'hello'), 'u1', 'c1');
    expect([...mind.sessions.values()][0].messages.map(m => m.content)).toEqual(['Conversation started: T', 'hello']);
  });

  it('caps the queue per conversation and reports dropped events', async () => {
    const mind = fakeMind();
    const onError = vi.fn();
    const a = adapter(mind, { onError, maxPendingPerConversation: 2 });
    mind.setFail(true);
    for (let i = 1; i <= 4; i++) await a.addMessage(msg(`m${i}`, 'user', `n${i}`), 'u1', 'c1');
    expect(a.pendingWrites).toBe(2);
    expect(onError.mock.calls.map(c => c[1])).toContain('queue MIND writes');
    mind.setFail(false);
    await a.flush();
    expect([...mind.sessions.values()][0].messages.map(m => m.content)).toEqual(['n3', 'n4']);
  });

  it('setWorkingMemory does not throw when MIND is down (unless strict)', async () => {
    const mind = fakeMind();
    mind.setFail(true);
    const onError = vi.fn();
    await expect(adapter(mind, { onError }).setWorkingMemory({ userId: 'u1', scope: 'user', content: 'x' })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalled();
    const strict = adapter(mind, { strict: true });
    await expect(strict.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'x' })).rejects.toBeInstanceOf(MindApiError);
    expect(strict.pendingWrites).toBe(0);
  });

  it('strict mode throws MIND errors', async () => {
    const mind = fakeMind();
    mind.setFail(true);
    const a = adapter(mind, { strict: true });
    await expect(a.getConversation('c1')).rejects.toBeInstanceOf(MindApiError);
  });

  it('mirrorConversations: false never calls MIND for conversations', async () => {
    const mind = fakeMind();
    const a = adapter(mind, { mirrorConversations: false });
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'T', metadata: {} });
    await a.addMessage(msg('m1', 'user', 'one'), 'u1', 'c1');
    expect(await a.getMessages('u1', 'c1')).toHaveLength(1);
    expect(mind.calls).toHaveLength(0);
  });

  it('stores working memory in MIND entries, replacing the old version', async () => {
    const mind = fakeMind();
    const a = adapter(mind);
    expect(await a.getWorkingMemory({ userId: 'u1', scope: 'user' })).toBeNull();
    await a.setWorkingMemory({ userId: 'u1', scope: 'user', content: '# Profile\n- name: Ana' });
    await a.setWorkingMemory({ userId: 'u1', scope: 'user', content: '# Profile\n- name: Ana\n- city: Lisbon' });
    expect(mind.entries.size).toBe(1);
    const e = [...mind.entries.values()][0];
    expect(e.title).toBe('VoltAgent working memory for user u1');
    expect(e.tags).toEqual(expect.arrayContaining(['voltagent', 'voltagent-working-memory']));

    // a different process reads the same working memory
    expect(await adapter(mind).getWorkingMemory({ userId: 'u1', scope: 'user' })).toContain('Lisbon');
    // other users are separate
    expect(await adapter(mind).getWorkingMemory({ userId: 'u2', scope: 'user' })).toBeNull();

    await a.setWorkingMemory({ conversationId: 'c1', scope: 'conversation', content: 'conv notes' });
    expect(await adapter(mind).getWorkingMemory({ conversationId: 'c1', scope: 'conversation' })).toBe('conv notes');

    await adapter(mind).deleteWorkingMemory({ userId: 'u1', scope: 'user' });
    expect(await a.getWorkingMemory({ userId: 'u1', scope: 'user' })).toBeNull();
    expect(mind.entries.size).toBe(1);
  });

  it('workingMemory: false keeps working memory in the cache', async () => {
    const mind = fakeMind();
    const a = adapter(mind, { workingMemory: false });
    await a.setWorkingMemory({ userId: 'u1', scope: 'user', content: 'x' });
    expect(await a.getWorkingMemory({ userId: 'u1', scope: 'user' })).toBe('x');
    expect(mind.calls).toHaveLength(0);
  });

  it('delegates workflow state and steps to the cache', async () => {
    const mind = fakeMind();
    const cache = new InMemoryStorageAdapter();
    const a = adapter(mind, { cache });
    const now = new Date();
    await a.setWorkflowState('x1', { id: 'x1', workflowId: 'w', workflowName: 'W', status: 'suspended', createdAt: now, updatedAt: now } as any);
    expect((await a.getWorkflowState('x1'))?.status).toBe('suspended');
    expect(await cache.getWorkflowState('x1')).toBeTruthy();
    expect((await a.getSuspendedWorkflowStates('w')).length).toBe(1);
    expect(await a.getConversationSteps('u1', 'c1')).toEqual([]);
    expect(mind.calls).toHaveLength(0);
  });

  it('lists conversations from the cache', async () => {
    const mind = fakeMind();
    const a = adapter(mind);
    await a.createConversation({ id: 'c1', resourceId: 'agent', userId: 'u1', title: 'A', metadata: {} });
    await a.createConversation({ id: 'c2', resourceId: 'agent', userId: 'u1', title: 'B', metadata: {} });
    expect((await a.getConversationsByUserId('u1')).length).toBe(2);
    expect(await a.countConversations({ userId: 'u1' })).toBe(2);
    expect((await a.getConversations('agent')).length).toBe(2);
    expect((await a.queryConversations({ resourceId: 'agent', limit: 1 })).length).toBe(1);
  });
});
