# @astramindapp/voltagent

[![CI](https://github.com/theastraway/mind-voltagent/actions/workflows/ci.yml/badge.svg)](https://github.com/theastraway/mind-voltagent/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@astramindapp/voltagent)](https://www.npmjs.com/package/@astramindapp/voltagent)

[MIND](https://m-i-n-d.ai) long-term memory for [VoltAgent](https://voltagent.dev).

MIND is a persistent memory and knowledge graph for AI agents: people, projects, decisions, to-dos and past outcomes that carry over between sessions, tools and agents. This package plugs MIND into VoltAgent three ways:

- **`MindStorageAdapter`**: a VoltAgent `StorageAdapter` for `new Memory({ storage })`. Conversations and messages are written to a MIND agent session per conversation, so they survive restarts and show up in MIND. Working memory (conversation or user scope) is stored as a private MIND entry, so it follows a user across processes and machines.
- **`MindRetriever`**: a VoltAgent `BaseRetriever` for semantic recall. Before each answer it searches the user's whole MIND knowledge graph, not only this agent's past messages.
- **`mindTools()`**: `mind_remember`, `mind_query` and `mind_context`, built with `createTool`, so the agent can store and look things up on its own.

Use any of the three on its own, or all together.

## Install

```bash
npm install @astramindapp/voltagent @voltagent/core ai zod
```

Get a MIND API key (it starts with `mind_`) at [m-i-n-d.ai](https://m-i-n-d.ai) → Settings → Developer → API Keys, and set it as `MIND_API_KEY`. Node.js 20 or later, `@voltagent/core` 2.x.

## Agent with MIND memory

```ts
import { Agent, Memory, VoltAgent } from '@voltagent/core';
import { MindRetriever, MindStorageAdapter, mindTools } from '@astramindapp/voltagent';

const agent = new Agent({
  name: 'Assistant',
  instructions: 'You are a helpful assistant with long-term memory. Check MIND before answering questions about the user.',
  model: 'anthropic/claude-sonnet-5-5',
  memory: new Memory({
    storage: new MindStorageAdapter(), // reads MIND_API_KEY
    workingMemory: {
      enabled: true,
      scope: 'user',
      template: '# User profile\n- Name:\n- Preferences:\n',
    },
  }),
  retriever: new MindRetriever(),
  tools: mindTools(),
});

new VoltAgent({ agents: { agent } });

const res = await agent.generateText('Remember that my favorite editor is Neovim.', {
  userId: 'user-123',
  conversationId: 'support-42',
});
console.log(res.text);
```

## Storage adapter

```ts
import { Memory } from '@voltagent/core';
import { MindStorageAdapter } from '@astramindapp/voltagent';

const memory = new Memory({ storage: new MindStorageAdapter() });
```

How VoltAgent data maps to MIND:

| VoltAgent | MIND | Notes |
| --- | --- | --- |
| Conversation and its messages | One agent session per conversation (MIND Chat → Agents), external id `voltagent:<conversationId>` | Written as an append-only log. Each message is readable text in MIND; the full `UIMessage` is kept in the message metadata. |
| Reading a conversation after a restart | Replayed from the MIND session into the local cache on first access | Deletes, clears and renames are replayed too. |
| Working memory, `conversation` or `user` scope | A private MIND entry titled `VoltAgent working memory for user <id>` (or `for conversation <id>`) | Tagged `voltagent` and `voltagent-working-memory`. Each update writes a new entry and deletes the old one. |
| `deleteConversation` | Logs the deletion, closes the MIND session and deletes the transcript document closing creates | MIND API keys cannot delete agent sessions, so the closed session stays visible in MIND. |
| Conversation lists and counts, conversation steps, workflow state | The local cache only | See below. |

Reads are served from a local cache (VoltAgent's `InMemoryStorageAdapter` by default). Every write goes to the cache and to MIND. When a conversation is not in the cache, the adapter loads it from MIND once, then serves it locally.

**Listing conversations** (`getConversations`, `queryConversations`, `countConversations`) only sees conversations this process has created or loaded. Conversation steps and workflow state are not sent to MIND. If you need those to survive restarts, pass a persistent cache:

```ts
import { LibSQLMemoryAdapter } from '@voltagent/libsql';

new MindStorageAdapter({ cache: new LibSQLMemoryAdapter({ url: 'file:./.voltagent/memory.db' }) });
```

### When MIND is unreachable

`onError` and `strict` are options of `MindStorageAdapter`, set in the config below. They are separate from the agent's `hooks.onError`, which never sees these errors.

- **Default (`strict: false`)**: the agent keeps running on the local cache and each MIND error goes to `onError` (default `console.warn`). A write that fails is queued in process memory and retried on the next write to the same conversation or working memory, or when you call `await storage.flush()`. Conversation events are retried in order. For working memory only the newest version is kept: once a newer version reaches MIND through the same adapter instance, an older queued one is dropped and never written over it (0.1.2 and later). This check is per adapter instance: another instance for the same user, including one in another process, does not see it, and its older queued value can replace a newer one. Give each user's working memory one writer if that matters. `storage.pendingWrites` tells you how many are waiting. The queue keeps the newest 1000 events per conversation (`maxPendingPerConversation`); older ones are dropped and reported to `onError`.
- **Queued writes are lost if the process exits first.** Call `await storage.flush()` before shutdown, after you stop starting new work. It waits for writes already in flight (0.1.3 and later), then retries the queue. It resolves to the number of writes still queued; anything above 0 did not reach MIND, so retry or report it instead of treating the shutdown as clean. A restart only recovers what reached MIND.
- **`strict: true`**: MIND errors are thrown to the caller and nothing is queued, so the caller owns the retry. Retrying a failed message write sends it again (0.1.3 and later; in 0.1.2 a retry of the same message could resolve without sending it). This holds when you call `Memory` or the adapter yourself. Inside agent calls, VoltAgent's `MemoryManager.saveMessage` logs and swallows storage errors, so in strict mode a failed message write is neither queued nor retried, and the agent caller never sees the error. Use the default mode for agents.

```ts
// before the process exits
const pending = await storage.flush();
if (pending > 0) console.error(`${pending} MIND write(s) still queued; they are lost if the process exits now`);
```

```ts
new MindStorageAdapter({
  apiKey: process.env.MIND_API_KEY, // optional, defaults to MIND_API_KEY
  baseUrl: 'https://m-i-n-d.ai',    // optional, defaults to MIND_BASE_URL or https://m-i-n-d.ai
  cache: new InMemoryStorageAdapter(), // local store for reads, lists, steps and workflow state
  mirrorConversations: true,        // false: keep conversations local, use MIND only for working memory
  workingMemory: true,              // false: keep working memory in the cache
  sourceKey: 'voltagent',           // MIND session source
  agent: 'VoltAgent',               // agent name shown on the MIND session
  tags: ['voltagent'],              // tags on sessions and working-memory entries
  strict: false,                    // throw MIND errors instead of queueing and reporting them
  onError: (err, operation) => console.warn(`MIND ${operation} failed:`, err), // where non-strict MIND errors go (not the agent's hooks.onError)
  maxPendingPerConversation: 1000,  // queued writes kept per conversation while MIND is down
});
```

The adapter uses one MIND account (one API key) for every user of the app. For per-user MIND accounts, use the tools and retriever with a per-call key (below).

## Retriever

```ts
import { MindRetriever } from '@astramindapp/voltagent';

const agent = new Agent({ /* ... */ retriever: new MindRetriever() });
```

Before each answer, VoltAgent calls the retriever with the conversation. `MindRetriever` searches MIND with the latest user message and adds what it finds to the system prompt inside a `<mind_memory>` block. It runs MIND search in retrieve-only mode, so MIND's own LLM is not called and the search costs no MIND credits.

VoltAgent's built-in semantic search needs an embedding model and a vector store; `MindRetriever` does not, because MIND indexes everything itself. It also finds things the user stored from other tools and agents, not only this agent's messages.

```ts
new MindRetriever({
  mode: 'mix',              // optional: mix, hybrid, global, local, naive (default: server default)
  maxContextTokens: 4000,   // context budget for each search (default 4000)
  failOpen: true,           // on a MIND error return no context instead of failing the answer (default true)
  toolName: 'search_mind',  // name used when you pass retriever.tool to an agent as a tool
});
```

To let the model decide when to search instead, pass it as a tool: `tools: [new MindRetriever().tool]`.

## Tools

| Tool | What it does | MIND endpoint |
| --- | --- | --- |
| `mind_remember` | Stores a private entry (a fact, preference, decision or outcome). | `POST /developer/v1/entries` |
| `mind_query` | Searches the knowledge graph and returns retrieved context for the model to read. Runs retrieve-only, so MIND's own LLM is not called. | `POST /developer/v1/query` |
| `mind_context` | Loads identity, rules, priorities and recent activity. | `POST /developer/v1/context` |

```ts
import { createMindQueryTool, createMindRememberTool, mindTools } from '@astramindapp/voltagent';

mindTools({
  apiKey: process.env.MIND_API_KEY, // optional, defaults to MIND_API_KEY
  baseUrl: 'https://m-i-n-d.ai',    // optional
  tags: ['voltagent'],              // tags added to every remembered entry (default ['voltagent'])
  folder: 'Agents/My App',          // optional MIND folder for remembered entries
});

// or pick some
const tools = [createMindQueryTool(), createMindRememberTool()];
```

## One MIND account per user

Each API key belongs to one MIND account. In a multi-user app, put the signed-in user's key in the operation context, and the tools and retriever use it for that call. It is not sent to the model.

```ts
await agent.generateText(input, {
  userId: user.id,
  context: new Map([['mindApiKey', user.mindApiKey]]),
});
```

## Links

- MIND developer docs and API keys: [m-i-n-d.ai/developer](https://m-i-n-d.ai/developer)
- VoltAgent memory docs: [voltagent.dev/docs/agents/memory/overview](https://voltagent.dev/docs/agents/memory/overview/)
- MIND MCP server, for VoltAgent's MCP support: [@astramindapp/mcp-server](https://www.npmjs.com/package/@astramindapp/mcp-server)
- MIND for the Vercel AI SDK: [@astramindapp/ai-sdk](https://www.npmjs.com/package/@astramindapp/ai-sdk)
- MIND for Mastra: [@astramindapp/mastra](https://www.npmjs.com/package/@astramindapp/mastra)
- MIND for LangChain.js: [@astramindapp/langchain](https://www.npmjs.com/package/@astramindapp/langchain)

## Development

```bash
npm install
npm test                                      # unit tests against a fake MIND API
MIND_TEST_API_KEY=mind_... npm run test:live  # live test; use a throwaway test account
```

The live test mirrors a conversation, restores it in a fresh adapter, round-trips working memory, calls the tools and retriever, then deletes the conversation. It deletes every entry and document it creates and checks they are gone. The closed agent session stays, because API keys cannot delete sessions.

MIND is built and maintained by Astra AI, the publisher of this package.

## License

MIT
