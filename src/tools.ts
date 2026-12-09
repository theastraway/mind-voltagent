import { createTool } from '@voltagent/core';
import { z } from 'zod';
import { MindClient, type MindClientOptions } from './client.js';

/**
 * Keys read from VoltAgent's per-call `context` map. Set them (for example
 * `agent.generateText(input, { context: new Map([['mindApiKey', userKey]]) })`)
 * to use a different MIND account per request, one key per end user.
 */
export const MIND_API_KEY_CONTEXT_KEY = 'mindApiKey';
export const MIND_BASE_URL_CONTEXT_KEY = 'mindBaseUrl';

export interface MindConfig extends Partial<MindClientOptions> {
  /**
   * MIND API key (starts with `mind_`). Defaults to `process.env.MIND_API_KEY`.
   * Create one at https://m-i-n-d.ai → Settings → Developer → API Keys.
   */
  apiKey?: string;
  /** Use an existing client instead of creating one from `apiKey`/`baseUrl`. */
  client?: MindClient;
}

export interface MindToolsConfig extends MindConfig {
  /** Tags added to every entry `mind_remember` stores. Defaults to `['voltagent']`. */
  tags?: string[];
  /** Folder (id, name or "Parent/Child" path) for remembered entries. Omit and MIND files them. */
  folder?: string;
}

type ContextCarrier = { context?: { get?: (key: string | symbol) => unknown } } | undefined;

export function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] || undefined : undefined;
}

/**
 * Returns a function that picks the MIND client for a call: the per-call context key first,
 * then the configured client / apiKey, then `MIND_API_KEY`.
 */
export function clientResolver(config: MindConfig = {}) {
  let cached: MindClient | undefined = config.client;
  return (ctx?: ContextCarrier): MindClient => {
    const map = ctx?.context;
    const get = (k: string) => (typeof map?.get === 'function' ? map.get(k) : undefined);
    const ctxKey = get(MIND_API_KEY_CONTEXT_KEY);
    if (typeof ctxKey === 'string' && ctxKey) {
      const ctxBase = get(MIND_BASE_URL_CONTEXT_KEY);
      return new MindClient({
        ...config,
        apiKey: ctxKey,
        baseUrl: typeof ctxBase === 'string' && ctxBase ? ctxBase : (config.baseUrl ?? env('MIND_BASE_URL')),
      });
    }
    if (cached) return cached;
    const apiKey = config.apiKey ?? env('MIND_API_KEY');
    if (!apiKey) {
      throw new Error(
        'MIND API key missing: pass { apiKey }, set MIND_API_KEY, or put "mindApiKey" in the operation context. Create a key at https://m-i-n-d.ai/developer',
      );
    }
    cached = new MindClient({ ...config, apiKey, baseUrl: config.baseUrl ?? env('MIND_BASE_URL') });
    return cached;
  };
}

/** Render a /developer/v1/context response as plain text for a prompt. */
export function renderContext(res: {
  sections?: Array<{ section: string; status?: string; items?: Array<{ text: string; date?: string | null }> }>;
}): string {
  const parts: string[] = [];
  for (const s of res?.sections ?? []) {
    const items = (s.items ?? []).filter(i => i?.text);
    if (!items.length) continue;
    parts.push(
      `## ${s.section.toUpperCase()}\n` + items.map(i => `- ${i.text.trim()}${i.date ? ` [${i.date}]` : ''}`).join('\n'),
    );
  }
  return parts.join('\n\n');
}

const sectionEnum = z.enum(['soul', 'user', 'rules', 'priorities', 'recent']);

/** `mind_remember`: store a private entry in MIND. */
export function createMindRememberTool(config: MindToolsConfig = {}) {
  const getClient = clientResolver(config);
  const baseTags = config.tags ?? ['voltagent'];
  return createTool({
    name: 'mind_remember',
    description:
      "Save something worth remembering to MIND, the user's long-term memory: a fact, preference, decision, or the outcome of a task. Stored as a private entry. Write a self-contained note with names and dates so it can be found later.",
    parameters: z.object({
      content: z.string().min(1).describe('What to remember, written as a complete, self-contained note.'),
      title: z.string().optional().describe('Short plain-language title.'),
      tags: z.array(z.string()).optional().describe('Optional tags.'),
    }),
    execute: async ({ content, title, tags }, options) => {
      const res = await getClient(options).createEntry({
        content,
        ...(title ? { title } : {}),
        tags: [...new Set([...baseTags, ...(tags ?? [])])],
        ...(config.folder ? { folder: config.folder } : {}),
      });
      return { stored: true, id: res?.entry_id ?? res?.id ?? null, title: res?.title ?? title ?? null };
    },
  });
}

/** `mind_query`: search the user's MIND knowledge graph (retrieve-only, no MIND credits). */
export function createMindQueryTool(config: MindConfig & { maxContextTokens?: number } = {}) {
  const getClient = clientResolver(config);
  return createTool({
    name: 'mind_query',
    description:
      "Search MIND, the user's long-term memory and knowledge graph (people, projects, decisions, past work). Call it before answering anything about the user's world. Ask a specific, full-sentence question. An empty result means the query missed, not that the thing does not exist.",
    parameters: z.object({
      query: z.string().min(1).describe('A specific, full-sentence question.'),
      mode: z
        .enum(['mix', 'hybrid', 'global', 'local', 'naive'])
        .optional()
        .describe('naive = exact passages, local = one entity, global = themes, mix = most complete.'),
    }),
    execute: async ({ query, mode }, options) => {
      const res = await getClient(options).query({
        query,
        retrieve_only: true,
        max_context_tokens: config.maxContextTokens ?? 8000,
        ...(mode ? { mode } : {}),
      });
      return { context: res?.response ?? '', sources: res?.sources ?? [] };
    },
  });
}

/** `mind_context`: load the user's identity, rules, priorities and recent activity. */
export function createMindContextTool(config: MindConfig = {}) {
  const getClient = clientResolver(config);
  return createTool({
    name: 'mind_context',
    description:
      "Load the user's persistent context from MIND: who they are, their rules, current priorities and recent activity. Call it at the start of a task.",
    parameters: z.object({
      for_task: z.string().optional().describe('One or two sentences on the task, to steer what comes back.'),
      sections: z.array(sectionEnum).optional().describe('Sections to load. Defaults to all five.'),
    }),
    execute: async ({ for_task, sections }, options) => {
      const res = await getClient(options).context({
        ...(for_task ? { for_task } : {}),
        ...(sections?.length ? { sections } : {}),
      });
      return { context: renderContext(res) };
    },
  });
}

/**
 * VoltAgent tools that give an agent MIND as its long-term memory:
 * `mind_remember`, `mind_query` and `mind_context`. Pass the array to an Agent's `tools`.
 */
export function mindTools(config: MindToolsConfig = {}) {
  return [createMindRememberTool(config), createMindQueryTool(config), createMindContextTool(config)];
}
