/**
 * Live test against the real MIND API. Runs only when MIND_TEST_API_KEY is set (a throwaway
 * test account key). It deletes everything it creates: entries and the transcript document.
 * The agent session itself is closed (API keys cannot delete sessions).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Memory } from '@voltagent/core';
import type { UIMessage } from 'ai';
import { MindApiError, MindClient, MindRetriever, MindStorageAdapter, mindTools } from '../src/index.js';

const apiKey = process.env.MIND_TEST_API_KEY;
const baseUrl = process.env.MIND_BASE_URL;
const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const conversationId = `live-${run}`;
const userId = `live-user-${run}`;

const msg = (id: string, role: 'user' | 'assistant', text: string): UIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text }],
});

async function gone(p: Promise<unknown>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch (e) {
    return e instanceof MindApiError && (e.status === 404 || e.status === 410);
  }
}

describe.skipIf(!apiKey)('live MIND API', () => {
  const client = new MindClient({ apiKey: apiKey!, baseUrl });
  const errors: unknown[] = [];
  const onError = (e: unknown) => errors.push(e);
  const createdEntries: string[] = [];
  let sessionId = '';

  afterAll(async () => {
    if (!apiKey) return;
    const cleanup: string[] = [];
    // Delete anything left behind by a failed assertion.
    const leftovers = await client.searchEntries(run, 50).catch(() => ({ entries: [] }));
    for (const e of leftovers.entries ?? []) {
      const id = (e.entry_id ?? e.id) as string;
      if (id && !createdEntries.includes(id)) createdEntries.push(id);
    }
    for (const id of createdEntries) {
      await client.deleteEntry(id).catch(() => undefined);
      if (!(await gone(client.getEntry(id)))) cleanup.push(`entry ${id} still exists`);
    }
    if (sessionId) {
      const s = await client.getSession(sessionId, { limit: 1 }).catch(() => null);
      if (s && s.status !== 'ended') {
        const closed = await client.closeSession(sessionId, 'live test cleanup').catch(() => null);
        if (closed?.mirror_doc_id) await client.deleteDocument(closed.mirror_doc_id).catch(() => undefined);
      }
    }
    expect(cleanup).toEqual([]);
  });

  it('mirrors a conversation into MIND and restores it in a fresh process', async () => {
    const a = new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true });
    const memory = new Memory({ storage: a });
    await a.createConversation({ id: conversationId, resourceId: 'live-agent', userId, title: `Live test ${run}`, metadata: { run } });
    await memory.addMessage(msg('m1', 'user', `My favourite colour is teal (${run}).`), userId, conversationId);
    await memory.addMessage(msg('m2', 'assistant', 'Noted: teal.'), userId, conversationId);
    await memory.addMessage(msg('m3', 'user', 'Delete me.'), userId, conversationId);
    await a.deleteMessages(['m3'], userId, conversationId);
    sessionId = await a.sessionFor(conversationId);

    const log = await a.readLog(conversationId);
    expect(log.map(m => m.content)).toEqual(
      expect.arrayContaining([`My favourite colour is teal (${run}).`, 'Noted: teal.']),
    );

    const b = new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true });
    const conv = await b.getConversation(conversationId);
    expect(conv).toMatchObject({ id: conversationId, userId, title: `Live test ${run}`, metadata: { run } });
    const msgs = await b.getMessages(userId, conversationId);
    expect(msgs.map(m => m.id)).toEqual(['m1', 'm2']);
    expect(msgs[0].parts[0]).toMatchObject({ type: 'text', text: `My favourite colour is teal (${run}).` });
  });

  it('stores working memory in a MIND entry and reads it from another process', async () => {
    const a = new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true, mirrorConversations: false });
    await a.setWorkingMemory({ userId, scope: 'user', content: `# Profile\n- colour: teal\n- run: ${run}` });
    await a.setWorkingMemory({ userId, scope: 'user', content: `# Profile\n- colour: teal\n- city: Lisbon\n- run: ${run}` });

    const b = new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true, mirrorConversations: false });
    expect(await b.getWorkingMemory({ userId, scope: 'user' })).toContain('Lisbon');

    await b.deleteWorkingMemory({ userId, scope: 'user' });
    const c = new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true, mirrorConversations: false });
    expect(await c.getWorkingMemory({ userId, scope: 'user' })).toBeNull();
  });

  it('tools and retriever work against the real API', async () => {
    const [remember, query, context] = mindTools({ apiKey, baseUrl });
    const stored: any = await remember.execute!(
      { content: `VoltAgent live test ${run}: the test user likes teal.`, title: `VoltAgent live test ${run}` } as any,
      {} as any,
    );
    expect(stored.stored).toBe(true);
    createdEntries.push(stored.id);

    const q: any = await query.execute!({ query: 'What does the test user like?' } as any, {} as any);
    expect(typeof q.context).toBe('string');
    const ctx: any = await context.execute!({ sections: ['user'] } as any, {} as any);
    expect(typeof ctx.context).toBe('string');

    const r = await new MindRetriever({ apiKey, baseUrl, failOpen: false }).retrieve('What does the test user like?');
    expect(typeof r).toBe('string');
  });

  it('deleteConversation closes the session and removes the transcript document', async () => {
    const a = new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true });
    expect(await a.getConversation(conversationId)).toBeTruthy();
    await a.deleteConversation(conversationId);
    const s = await client.getSession(sessionId, { limit: 1 });
    expect(s.status).toBe('ended');
    expect(await new MindStorageAdapter({ apiKey, baseUrl, onError, strict: true }).getConversation(conversationId)).toBeNull();
    expect(errors).toEqual([]);
  });
});
