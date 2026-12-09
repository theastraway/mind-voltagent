import { BaseRetriever, type RetrieveOptions, type RetrieverOptions } from '@voltagent/core';
import type { QueryMode } from './client.js';
import { clientResolver, type MindConfig } from './tools.js';

export interface MindRetrieverOptions extends MindConfig {
  /** MIND search mode. Omit for the server default. */
  mode?: QueryMode;
  /** Ceiling on retrieved context in tokens. Default 4000 (keeps the prompt small). */
  maxContextTokens?: number;
  /** If MIND cannot be reached, return an empty string instead of throwing. Default true. */
  failOpen?: boolean;
  /** Name of the pre-built `retriever.tool`. Default `search_mind`. */
  toolName?: string;
  /** Description of the pre-built `retriever.tool`. */
  toolDescription?: string;
  /** VoltAgent retriever options passed to BaseRetriever (logger and so on). */
  retrieverOptions?: Omit<RetrieverOptions, 'toolName' | 'toolDescription'>;
}

type MessageLike = { role?: string; content?: unknown };

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(p => (typeof p === 'string' ? p : p && typeof p === 'object' && 'text' in p ? String((p as { text: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

/** The text MIND should search for: the input string, or the last user message. */
export function queryFromInput(input: string | MessageLike[]): string {
  if (typeof input === 'string') return input.trim();
  for (let i = input.length - 1; i >= 0; i--) {
    const m = input[i];
    if (m?.role === 'user') {
      const t = messageText(m.content).trim();
      if (t) return t;
    }
  }
  return '';
}

/**
 * Semantic recall from MIND. Pass it as an Agent's `retriever` and every call is grounded in
 * what MIND knows about the user; or add `retriever.tool` to `tools` so the model decides
 * when to search.
 *
 * ```ts
 * new Agent({ name: 'assistant', model, instructions: '...', retriever: new MindRetriever() })
 * ```
 */
export class MindRetriever extends BaseRetriever {
  private readonly mind: MindRetrieverOptions;
  private readonly resolveClient: ReturnType<typeof clientResolver>;

  constructor(options: MindRetrieverOptions = {}) {
    super({
      ...(options.retrieverOptions ?? {}),
      toolName: options.toolName ?? 'search_mind',
      toolDescription:
        options.toolDescription ??
        "Search MIND, the user's long-term memory and knowledge graph, for people, projects, decisions and past work relevant to the question.",
    });
    this.mind = options;
    this.resolveClient = clientResolver(options);
  }

  async retrieve(input: string | MessageLike[], options: RetrieveOptions = {} as RetrieveOptions): Promise<string> {
    const query = queryFromInput(input as string | MessageLike[]);
    if (!query) return '';
    try {
      const res = await this.resolveClient(options as { context?: Map<string | symbol, unknown> }).query({
        query,
        retrieve_only: true,
        max_context_tokens: this.mind.maxContextTokens ?? 4000,
        ...(this.mind.mode ? { mode: this.mind.mode } : {}),
      });
      const text = typeof res?.response === 'string' ? res.response.trim() : '';
      if (!text) return '';
      return `<mind_memory>\nRelevant context retrieved from MIND, the user's long-term memory. It may be partial; facts carry dates and newer facts win.\n\n${text}\n</mind_memory>`;
    } catch (err) {
      if (this.mind.failOpen === false) throw err;
      return '';
    }
  }
}
