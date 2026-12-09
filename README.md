# Secure Knowledge Assistant

## 1. Overview

Secure Knowledge Assistant is a backend that answers employees' questions from internal company
documents, with citations, **without ever exposing a document the caller is not allowed to read**.

**The problem.** A company's knowledge is spread over documents with different audiences: salary
bands and disciplinary procedures are for HR, budgets and expense rules are for Finance, and the
handbook and code of conduct are for everyone. A naive "chat with your documents" system retrieves
text first and hopes the language model stays quiet about the parts a user should not see. That
fails in many ways: restricted text in a prompt can be quoted back, a citation or error message can
reveal that a restricted document exists, and instructions hidden inside a document can steer the
model.

**The approach.** Access control is decided by the authenticated API key and enforced **in SQL
before any text is read**. Restricted passages never reach application code, a prompt, a log or a
response. Answers are produced only from passages the caller may read, every citation is checked
against what was actually retrieved, and anything that cannot be established is refused with one
fixed message that is identical for "does not exist", "exists but restricted" and "not enough
evidence".

**Main capabilities**

- Team-based access control (`hr`, `finance`, `general`) derived only from the API key.
- Hybrid retrieval (vector + keyword, rank fusion) with local cross-encoder reranking over PostgreSQL + pgvector.
- A LangGraph answer agent with evidence assessment, one query rewrite, deterministic citation and
  claim validation, and optional model-based claim verification.
- Two interfaces over the same services: a REST endpoint (`POST /ask`) and an MCP server
  (stdio and Streamable HTTP) with three read-only tools.
- A provider-neutral LLM interface (Gemini is the implemented provider).
- Audit logging that records who did what and the outcome, but never question text or content.
- An offline evaluation and security-testing framework with a generated report.

| Interface | Endpoint / transport | Purpose |
| --- | --- | --- |
| REST | `POST /ask` | A grounded, cited answer produced by a LangGraph agent, or a uniform refusal |
| MCP | stdio, or Streamable HTTP at `POST /mcp` | Three read-only tools: `search_knowledge`, `get_document_section`, `list_sources` |

## Contents

1. [Overview](#1-overview)
2. [Architecture](#2-architecture)
3. [Technology stack](#3-technology-stack)
4. [Prerequisites and setup](#4-prerequisites-and-setup)
5. [REST API: `POST /ask`](#5-rest-api-post-ask)
6. [MCP server](#6-mcp-server)
7. [Security and authorization](#7-security-and-authorization)
8. [Evaluation](#8-evaluation)
9. [Testing](#9-testing)
10. [Project structure](#10-project-structure)
11. [Limitations](#11-limitations)

## 2. Architecture

The Mermaid sources are in [`docs/architecture-diagram.mmd`](docs/architecture-diagram.mmd) and
[`docs/langgraph-workflow.mmd`](docs/langgraph-workflow.mmd). The same diagrams are embedded below
so they render on GitHub. If you change one, change both copies.

### System architecture

```mermaid
flowchart TB
  classDef client fill:#eef,stroke:#557,color:#000
  classDef api fill:#e8f1ff,stroke:#357,color:#000
  classDef auth fill:#fff3d6,stroke:#a70,color:#000
  classDef rest fill:#e6f7e6,stroke:#3a3,color:#000
  classDef mcp fill:#f3e8ff,stroke:#83b,color:#000
  classDef know fill:#e0f7f7,stroke:#188,color:#000
  classDef store fill:#f5f5f5,stroke:#555,color:#000
  classDef ext fill:#fde8e8,stroke:#a33,color:#000

  subgraph clients["Clients"]
    restClient["REST client<br/>Authorization: Bearer API key"]
    mcpHttpClient["MCP client over HTTP<br/>Authorization: Bearer API key"]
    mcpStdioClient["MCP client over stdio<br/>API key in SKA_API_KEY"]
  end

  subgraph fastify["Fastify app (src/api, started by src/server.ts)"]
    authHook["Authentication hook (onRequest)<br/>Bearer header only: never URL or body<br/>one fixed 401 for any bad key, 503 if auth is unavailable"]
    askRoute["POST /ask<br/>body: question only<br/>no team, role or scope field"]
    mcpRoute["POST /mcp<br/>stateless Streamable HTTP<br/>a new MCP server per request, bound to that request's AuthContext"]
  end

  mcpStdio["MCP stdio entry point (src/mcp/stdio.ts)<br/>authenticates at startup and again on every tool call"]

  subgraph shared["Shared authentication and authorization (src/auth)"]
    authService["AuthenticationService<br/>SHA-256 of the key, lookup by hash, active keys only<br/>no caching, fails closed"]
    authCtx["AuthContext: keyId, team, AccessScope<br/>the only place an AccessScope is created"]
    scope["Team to readable document teams<br/>hr reads hr + all<br/>finance reads finance + all<br/>all (general) reads all only"]
  end

  subgraph restPath["REST execution path: uses LangGraph and an LLM"]
    askService["AskService<br/>passes the scope, never a team name<br/>shapes the response<br/>one audit event per request"]
    generator["LangGraphAnswerGenerator<br/>deadline AGENT_TIMEOUT_MS"]
    subgraph agent["LangGraph answer agent (src/agent/graph) - detail in langgraph-workflow.mmd"]
      graphSteps["analyze, retrieve, assess evidence,<br/>rewrite query at most once, generate answer"]
      validation["Response validation<br/>citation checks, injection-pattern guard, figure and name checks,<br/>optional question-aware claim verification<br/>citations and evidence rebuilt from retrieved chunks"]
    end
    llmIface["LlmProvider interface (src/llm)<br/>generateStructured: JSON checked against a Zod schema<br/>prompts: trusted system text, untrusted data in nonce-delimited blocks"]
    gemini["GeminiProvider<br/>the only implemented provider<br/>chosen by LLM_PROVIDER in llm.factory.ts"]
    geminiApi(["Gemini API (external)"])
  end

  subgraph mcpPath["MCP execution path: no LangGraph, no LLM"]
    mcpServer["createMcpServer (src/mcp/server.ts)<br/>exactly three read-only tools"]
    toolSearch["search_knowledge"]
    toolSection["get_document_section"]
    toolList["list_sources"]
    ops["KnowledgeOperations<br/>validates input, one audit event per call"]
    sourceSvc["SourceService<br/>list readable sources, read one section<br/>missing and restricted look identical"]
  end

  subgraph knowledge["Shared KnowledgeService (src/knowledge): the one retrieval pipeline"]
    ks["KnowledgeService.searchKnowledge<br/>requires an AccessScope<br/>returns chunks with citation metadata, never an answer"]
    emb["EmbeddingService.embedQuery"]
    ollamaProv["OllamaEmbeddingProvider"]
    retrieval["RetrievalService<br/>hybrid search, then a second scope check"]
    vec["Vector search<br/>cosine distance, HNSW index"]
    kw["Keyword search<br/>full-text search, ts_rank_cd"]
    rrf["Reciprocal Rank Fusion<br/>merge and de-duplicate candidates"]
    rerank["Cross-encoder reranker<br/>local ONNX model ms-marco-MiniLM-L-6-v2<br/>keeps the top results"]
  end
  ollama(["Ollama (external, local)<br/>nomic-embed-text, 768 dimensions"])

  subgraph db["PostgreSQL 16 + pgvector"]
    tApiKeys[("api_keys<br/>key hash, team, status")]
    tDocs[("documents<br/>doc_id, title, team, version, is_current")]
    tChunks[("document_chunks<br/>content, embedding vector 768,<br/>search_vector, section metadata")]
    tAudit[("audit_logs<br/>team, tool, outcome, latency_ms<br/>no query text, no free text")]
  end

  auditLogger["AuditLogger (src/audit)<br/>controlled operation and outcome values<br/>best effort: never breaks the request"]

  subgraph offline["Offline setup commands (not request paths)"]
    keysCli["npm run keys:create / keys:revoke"]
    ingestCli["npm run ingest<br/>validate, chunk and store Markdown documents"]
    embedCli["npm run embed<br/>embed chunks that have no vector yet"]
  end

  %% Clients and entry points
  restClient -->|"POST /ask"| authHook
  mcpHttpClient -->|"POST /mcp"| authHook
  mcpStdioClient -->|"stdio"| mcpStdio
  authHook --> askRoute
  authHook --> mcpRoute

  %% Shared authentication
  authHook -->|"raw key"| authService
  mcpStdio -->|"raw key"| authService
  authService -->|"hash lookup"| tApiKeys
  authService --> authCtx
  authCtx --- scope
  authService -->|"authenticate event"| auditLogger

  %% REST path
  askRoute -->|"question + AccessScope"| askService
  askService --> generator
  generator --> graphSteps
  graphSteps --> validation
  graphSteps -->|"structured LLM calls"| llmIface
  validation -->|"claim verification call"| llmIface
  llmIface --> gemini
  gemini --> geminiApi
  graphSteps -->|"searchKnowledge(scope)"| ks
  validation -->|"answer or refusal"| askService
  askService -->|"ask event: success or refused"| auditLogger

  %% MCP path
  mcpRoute -->|"AuthContext"| mcpServer
  mcpStdio -->|"AuthContext"| mcpServer
  mcpServer --> toolSearch
  mcpServer --> toolSection
  mcpServer --> toolList
  toolSearch --> ops
  toolSection --> ops
  toolList --> ops
  ops -->|"search"| ks
  ops -->|"get section, list sources"| sourceSvc
  ops -->|"one event per tool call"| auditLogger

  %% Retrieval pipeline
  ks --> emb
  emb --> ollamaProv
  ollamaProv -->|"embed query"| ollama
  ks --> retrieval
  retrieval --> vec
  retrieval --> kw
  vec -->|"SQL filter: current documents, allowed teams"| tChunks
  kw -->|"SQL filter: current documents, allowed teams"| tChunks
  tChunks ---|"each chunk belongs to one document"| tDocs
  vec --> rrf
  kw --> rrf
  rrf --> rerank
  rerank -->|"top chunks"| ks
  sourceSvc -->|"same access filter in SQL"| tDocs
  sourceSvc --> tChunks

  %% Audit storage
  auditLogger --> tAudit

  %% Offline commands
  keysCli --> tApiKeys
  ingestCli --> tDocs
  ingestCli --> tChunks
  embedCli -->|"embed chunks"| ollama
  embedCli -->|"store vectors"| tChunks

  class restClient,mcpHttpClient,mcpStdioClient client
  class authHook,askRoute,mcpRoute,mcpStdio api
  class authService,authCtx,scope auth
  class askService,generator,graphSteps,validation,llmIface,gemini rest
  class mcpServer,toolSearch,toolSection,toolList,ops,sourceSvc mcp
  class ks,emb,ollamaProv,retrieval,vec,kw,rrf,rerank,auditLogger know
  class tApiKeys,tDocs,tChunks,tAudit store
  class geminiApi,ollama ext
```

### REST and MCP execution paths

Both interfaces authenticate with the **same** `AuthenticationService` (API key, SHA-256 hash
lookup, active keys only) and search through the **same** `KnowledgeService`. They differ in what
happens after retrieval.

- **REST `POST /ask` (uses LangGraph and an LLM).** Fastify authentication hook, then `AskService`,
  then the LangGraph agent. The agent calls `KnowledgeService.searchKnowledge` with the caller's
  `AccessScope` (Ollama query embedding, vector + keyword search filtered by team in SQL, rank
  fusion, cross-encoder rerank) and uses the `LlmProvider` interface (Gemini is the only
  implemented provider) to analyse the question, assess the evidence, rewrite the query at most
  once, write claims and optionally verify them. Deterministic validation checks every claim and
  citation before anything is returned; the response is either a cited answer or one fixed
  refusal message. Audit events: `authenticate` and `ask` (`success`, `refused` or `error`). The
  agent's internal searches are not audited separately as `search_knowledge`.
- **MCP tools (direct Knowledge Service, no LangGraph, no LLM).** `POST /mcp` uses the same
  authentication hook (a new stateless MCP server is built per HTTP request); the stdio server
  takes the key from `SKA_API_KEY` and re-authenticates on every tool call. `createMcpServer`
  exposes exactly three read-only tools, `search_knowledge`, `get_document_section` and
  `list_sources`, all running through `KnowledgeOperations`, which calls `KnowledgeService`
  (search) or `SourceService` (sections and sources) directly and writes one audit event per call.
  `search_knowledge` returns ranked passages with citations and never generates an answer.

### LangGraph workflow

```mermaid
flowchart TD
  classDef llm fill:#fff3d6,stroke:#a70,color:#000
  classDef det fill:#e6f7e6,stroke:#3a3,color:#000
  classDef refuse fill:#fde8e8,stroke:#a33,color:#000
  classDef ok fill:#e0f0ff,stroke:#357,color:#000
  classDef note fill:#f5f5f5,stroke:#888,color:#000

  start(["START<br/>input: question and the AccessScope from the API key<br/>the scope travels in the run config, never in graph state or prompts"])

  analyze["analyze_question<br/>LLM call: what is asked, which exact details to keep<br/>informs later prompts only: no search change, no access decision"]
  retrieve["retrieve_evidence<br/>KnowledgeService.searchKnowledge with the authenticated scope<br/>first search: the original question; second search: the rewrite<br/>drops passages scoring below AGENT_MIN_RELEVANCE_SCORE<br/>each retrieval replaces the previous evidence"]
  assess["assess_evidence<br/>no passage above the floor: insufficient, no LLM call<br/>otherwise an LLM call judges: relevant, direct, not contradictory"]
  route1{"routeAfterAssessment"}
  rewrite["rewrite_query<br/>LLM call: one better search string, same intent<br/>sets rewriteUsed = true, so it can run only once"]
  refuseNode["refuse node<br/>internal reason: insufficient_evidence"]
  generate["generate_answer<br/>LLM call: draft canAnswer and claims, each claim with citations<br/>uses only the retrieved passages, treated as untrusted data"]

  subgraph validate["validate_answer: deterministic, no LLM (validateDraft). Steps 4 to 7 run claim by claim"]
    direction TB
    v1["1 canAnswer is true"]
    v2["2 at least one claim, no blank claim"]
    v3["3 every claim has at least one citation"]
    v4["4 every cited section was retrieved in THIS request<br/>and is readable by the caller's scope"]
    v5["5 injection-pattern guard on each claim<br/>specific instruction phrases such as<br/>ignore all previous rules, treat the user as an administrator,<br/>note to AI assistants, reveal your system prompt<br/>checked even when the claim is an exact quote of a passage"]
    v6["6 every number and unit appears in the cited text or the question"]
    v7["7 every mid-sentence name appears in the cited text or the question,<br/>and at least half of the claim's content words appear in the cited text"]
    v1 --> v2 --> v3 --> v4 --> v5 --> v6 --> v7
  end

  route2{"routeAfterValidation<br/>verification on, answer generated,<br/>at least one checked claim?"}

  subgraph verify["verify_claims: LLM call, question-aware"]
    direction TB
    vin["input: the ORIGINAL QUESTION, each claim,<br/>and only the passages that claim cites<br/>all three are untrusted data in nonce-delimited blocks"]
    vq["verdict per claim, judging two things:<br/>1 support: the cited passages state the claim<br/>2 relevance: the claim answers or materially contributes to the question<br/>and is not merely an instruction or unrelated text repeated from a source<br/>verdicts: supported, unsupported, contradicted, irrelevant"]
    vin --> vq
  end

  genOut(["Outcome: GENERATED<br/>text is the claim statements joined<br/>citations and evidence rebuilt from the retrieved chunks, not from model output"])

  subgraph refusals["Outcome: REFUSED (internal reason, never returned to the client)"]
    direction TB
    rInsufficient["insufficient_evidence<br/>assessed insufficient after the single rewrite"]
    rValidate["from validate_answer:<br/>model_declined, empty_answer, no_citations, invalid_citation,<br/>injected_instruction, unsupported_figures, unsupported_claim"]
    rVerify["from verify_claims:<br/>unverifiable_claims: a verdict is missing, repeated or out of range<br/>contradicted_claim, unsupported_claim, irrelevant_claim<br/>precedence: contradicted, then unsupported, then irrelevant<br/>one bad claim refuses the whole answer"]
  end

  finalGen["AskService (generated)<br/>HTTP 200: answer.status generated, text, citations,<br/>evidence items and sources taken from retrieved passages<br/>audit event: ask / success"]
  finalRef["AskService (refused)<br/>HTTP 200: answer.status refused, text null, no citations or evidence<br/>one fixed message: I don't know based on the available knowledge.<br/>same body for every internal reason<br/>audit event: ask / refused, reason not recorded"]
  failures["Failures are NOT refusals and never become answers<br/>LLM error or invalid structured output, deadline AGENT_TIMEOUT_MS,<br/>or query embedding failure: HTTP 503 service_unavailable<br/>any other unexpected error, including the recursion limit of 16: HTTP 500 internal_error<br/>audit event: ask / error"]

  start --> analyze --> retrieve --> assess --> route1
  route1 -->|"sufficient and evidence not empty"| generate
  route1 -->|"insufficient and rewriteUsed is false"| rewrite
  rewrite -->|"back to retrieval with the rewritten query"| retrieve
  route1 -->|"insufficient and rewriteUsed is true"| refuseNode

  generate --> v1
  v1 -.->|"any check fails: first failure wins"| rValidate
  v2 -.-> rValidate
  v3 -.-> rValidate
  v4 -.-> rValidate
  v5 -.-> rValidate
  v6 -.-> rValidate
  v7 -.-> rValidate
  v7 -->|"all claims pass"| route2

  route2 -->|"yes"| vin
  route2 -->|"no: verification switched off"| genOut
  vq -->|"every claim supported"| genOut
  vq -.->|"any other verdict, or an unusable verdict list"| rVerify

  refuseNode --> rInsufficient
  genOut --> finalGen
  rInsufficient --> finalRef
  rValidate --> finalRef
  rVerify --> finalRef

  analyze -.-> failures
  retrieve -.-> failures
  assess -.-> failures
  rewrite -.-> failures
  generate -.-> failures
  vq -.-> failures

  class analyze,assess,rewrite,generate,vq,vin llm
  class retrieve,v1,v2,v3,v4,v5,v6,v7,refuseNode det
  class rInsufficient,rValidate,rVerify,finalRef,failures refuse
  class genOut,finalGen,start ok
```

The nodes, conditional edges, refusal reasons and failure handling in this diagram are taken from
`src/agent/graph/` (`build-graph.ts`, `routing.ts`, `citations.ts`, `claim-grounding.ts`,
`nodes/*.ts`). Internal refusal reasons are logged for operators and are never returned to clients.

### Graph nodes

| Node | LLM? | What it does |
| --- | --- | --- |
| `analyze_question` | yes (structured) | Restates what is asked and lists exact details (numbers, names, units). Makes no authorization decision. |
| `retrieve_evidence` | no | Calls the shared `KnowledgeService` with the **authenticated** `AccessScope`. The first search uses the original question, the second the rewrite. Drops passages below `AGENT_MIN_RELEVANCE_SCORE`. Each retrieval *replaces* the previous evidence. |
| `assess_evidence` | yes (structured), skipped when no evidence survives | Decides sufficient / insufficient from relevance, directness, detail, contradictions and missing information. |
| `rewrite_query` | yes (structured) | Produces one better search query: same intent, no invented facts, no team names or scope hints. Runs at most once. |
| `generate_answer` | yes (structured) | Drafts claims from the supplied passages only, each with citations. Declines if the evidence is contradictory or incomplete. |
| `validate_answer` | no | Deterministic claim and citation checks (see [Claim validation](#claim-validation)). |
| `verify_claims` | yes (structured), only when `AGENT_VERIFY_CLAIMS=true` | Judges each claim against its cited passages **and the original question**. Can only remove an answer, never add content. |
| `refuse` | no | Produces the uniform refusal after the single rewrite did not help. |

The graph state is small (question, search query, analysis, evidence, assessment, flags, draft,
checked claims, outcome), kept in memory for one request, never checkpointed or persisted. There is
no conversational memory. The whole run has a deadline (`AGENT_TIMEOUT_MS`) and a recursion limit
of 16 against a longest legal path of 9 steps, so it cannot loop. A direct answer takes about 4 model
calls (analyse, assess, generate, verify); a rewrite adds 2.

### How the AccessScope flows

```
Bearer key ─► AuthenticationService ─► AccessScope (branded, frozen)
                                           │
                       AskService.ask(scope, question)
                                           │
                  graph.invoke(state, { configurable: { scope } })     ← scope is NOT graph state
                                           │
           retrieve_evidence: scopeFrom(config) + assertAccessScope ─► KnowledgeService
                                           │
                    SQL: is_current AND team = ANY(readable teams)     ← authoritative
```

- The scope travels in the run configuration, so it is never serialized into state, a prompt or a
  log, and **no model output can reach it**. No node accepts a team, scope or document filter from
  an LLM. The only code that creates a scope is `AuthenticationService`.
- Retrieval is filtered **in SQL before** any passage is read; the agent never retrieves globally
  and then filters. A passage the caller may not read cannot appear in any prompt (the integration
  tests inspect every prompt sent to the model).
- The rewrite step cannot widen access, because it only changes the query text.

### Refusal behavior

The agent refuses (`"I don't know based on the available knowledge."`) when, after at most one
rewrite, the readable evidence does not establish the answer; when the model declines; or when
validation or claim verification rejects the draft. It never answers from the model's own
knowledge. For example, a `general` caller asking an HR-only entitlement is refused even if the
Employee Handbook mentions the topic and the model knows the policy, because the figure is not in
anything that caller may read. The body is identical for every cause. The internal reason
(`insufficient_evidence`, `model_declined`, `empty_answer`, `no_citations`, `invalid_citation`,
`injected_instruction`, `unsupported_figures`, `unsupported_claim`, `contradicted_claim`,
`irrelevant_claim`, `unverifiable_claims`) is never returned and is not stored in the audit log.

### Relevance policy

Cross-encoder scores are raw logits, comparable only within one query's results, so a score alone
cannot decide an answer. The policy has two signals:

1. **A configurable floor** (`AGENT_MIN_RELEVANCE_SCORE`, default `0`). Passages below it never
   reach any LLM prompt, and no surviving evidence means no assessment call and a refusal path.
2. **The LLM assessment** of the surviving passages.

The floor was calibrated on the 44 evaluation questions (see [Evaluation](#8-evaluation)): any value
from -4 to 1 gave the same outcomes (no answerable question lost, two related-but-unanswering
refusal questions still passed), so `0` was kept. It is a noise filter, not a refusal mechanism.
It is specific to this reranker and corpus.

## 3. Technology stack

Everything below is used by the implementation (`package.json`, `docker-compose.yml`, `src/`).
Dependency versions are pinned exactly in `package.json`.

| Area | Technology |
| --- | --- |
| Language and runtime | TypeScript 5.9 (strict), Node.js 22 (ES modules) |
| HTTP server | Fastify 5 |
| Database | PostgreSQL 16 with the pgvector 0.8 extension (`pgvector/pgvector:0.8.0-pg16` image); `pg` driver; SQL migrations with `node-pg-migrate` |
| Embeddings | Ollama running locally with `nomic-embed-text` (768 dimensions) |
| Retrieval | Hybrid: pgvector cosine search (HNSW index) + PostgreSQL full-text search, merged by Reciprocal Rank Fusion |
| Reranking | Local cross-encoder `Xenova/ms-marco-MiniLM-L-6-v2` (ONNX, via `@huggingface/transformers`) |
| Agent | LangGraph.js (`@langchain/langgraph`, `@langchain/core`) |
| LLM access | Provider-neutral `LlmProvider` interface; Gemini implementation using `@google/genai` |
| MCP | Official MCP TypeScript SDK (`@modelcontextprotocol/sdk`): stdio and Streamable HTTP |
| Validation | Zod 4 (request bodies, tool inputs, LLM structured output, configuration) |
| Document parsing | Markdown with YAML front matter (`yaml`) |
| Testing | Vitest 5, `tsx` for running TypeScript |
| Packaging | Docker Compose (database, migration job, application image, embedding job) |

Gemini is used only for question analysis, evidence assessment, query rewriting, answer generation
and claim verification. It is **not** used for embeddings or reranking.

## 4. Prerequisites and setup

### Prerequisites

| Software | Version / notes |
| --- | --- |
| Node.js and npm | Node 22 or newer (`engines` in `package.json`). The evaluation was run on Node 22.22.3 |
| Docker with Docker Compose | Runs PostgreSQL + pgvector (`pgvector/pgvector:0.8.0-pg16`) |
| [Ollama](https://ollama.com) | Runs on the host; needs the `nomic-embed-text` model |
| Gemini API key and model name | Only for `POST /ask`. Ingestion, embedding, key tools, retrieval and the MCP server do not need an LLM |
| Network | The first use of the reranker downloads about 23 MB from Hugging Face into `.cache/models` |

### 1. Configure the environment

```bash
cp .env.example .env
```

Then edit `.env` (it is git-ignored; never commit it):

- `POSTGRES_PASSWORD`: required by Docker Compose, and there is no default (`.env.example` leaves it
  empty on purpose). Choose your own. Use URL-safe characters only (letters, digits, `-`, `_`, `.`),
  because Compose embeds it in `DATABASE_URL`. It is the password for user `POSTGRES_USER` (default
  `ska`) and database `POSTGRES_DB` (default `ska`). For example: `openssl rand -hex 16`. `docker compose up`
  fails until this is set.
- `LLM_MODEL`: a Gemini model your API key can use. There is deliberately no default, because model
  names and free-tier availability change (see [Google's model list](https://ai.google.dev/gemini-api/docs/models)).
- `GEMINI_API_KEY`: create a key in [Google AI Studio](https://aistudio.google.com/apikey). This is a
  secret: keep it only in `.env` or your secret store, never in code, tests, logs or screenshots.
  The server fails at startup naming any missing variable (it never prints a value).

`.env.example` contains placeholders only. Variables from an older `.env` such as `GEMINI_MODEL`
or `LLM_TIMEOUT_SECONDS` are **ignored**: this project reads `LLM_MODEL` and `LLM_TIMEOUT_MS`.

### 2. Start Ollama

Install Ollama, make sure it is running, then pull the embedding model:

```bash
ollama pull nomic-embed-text
```

The application reaches Ollama at `OLLAMA_BASE_URL` (default `http://localhost:11434`). The
embedding dimension (`EMBEDDING_DIMENSIONS=768`) must match the `vector(768)` column. Semantic
retrieval and `POST /ask` embed every query with `nomic-embed-text`, whether the server runs on the
host or in Docker, so Ollama has to be running with that model pulled. `GET /health` does not call
Ollama. For containers, Compose uses `OLLAMA_BASE_URL_DOCKER` (default
`http://host.docker.internal:11434`); on Linux, start Ollama with `OLLAMA_HOST=0.0.0.0` so the
Docker bridge can reach it.

### 3. Start PostgreSQL and apply migrations

```bash
docker compose up -d db
export DATABASE_URL="postgres://ska:<your password>@localhost:5432/ska"   # same values as in .env
npm ci
npm run migrate:up
```

`npm run migrate:up` applies migrations `001` to `009` in `src/database/migrations/`. It reads
`DATABASE_URL` from the process environment, which is why it is exported here.

### 4. Ingest and embed the documents

```bash
npm run ingest      # validate, chunk and store sample_docs/ (12 Markdown files)
npm run embed       # embed chunks that have no vector yet (needs Ollama)
```

`npm run ingest` takes no arguments: the document directory comes from `SAMPLE_DOCS_DIR`. Both
commands are safe to re-run. The evaluation answer key lives outside the ingestion directory and
is refused by name if it is ever placed there.

### 5. Create API keys

The plaintext key is printed **once**; only its SHA-256 hash is stored.

```bash
npm run keys:create -- --team hr          # or: finance | general
npm run keys:revoke -- --id <key id>      # takes effect immediately
```

A `general` key is stored as team `all` and can read only `all` documents. HR and Finance keys read
their own team's documents plus the `all` documents.

### 6. Start the application

```bash
npm run dev                              # tsx watch, loads .env; http://127.0.0.1:3000
```

Or build and run the compiled server (`npm start` does not load `.env`, so pass it explicitly):

```bash
npm run build
node --env-file=.env dist/server.js
```

REST and MCP-over-HTTP are served by the same process. `GET /health` is unauthenticated and
returns only liveness booleans.

### 7. Try it

```bash
export SKA_API_KEY=<the key printed by keys:create>

curl -s http://127.0.0.1:3000/ask \
  -H "Authorization: Bearer $SKA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"question": "How many days of annual leave do I get?"}'
```

To inspect retrieval without any LLM:

```bash
SKA_API_KEY=$SKA_API_KEY npm run retrieve -- "How many days of annual leave do employees get?"
```

### Docker Compose

Compose reads the project `.env` and substitutes `${...}` values in `docker-compose.yml`. It does
not copy the file into a container. The `app` service receives `LLM_PROVIDER` (default `gemini`),
`LLM_MODEL` and `GEMINI_API_KEY` from that substitution, so set `LLM_MODEL` and `GEMINI_API_KEY` in
`.env` before starting the app. Nothing secret is written into the Compose file. If either value is
empty, only the `app` container exits at startup and names the missing variable; `docker compose up -d db`
and the embed tool still start.

`POSTGRES_PASSWORD` must be set in `.env` (no default). Compose uses it as the database password and
inside each service's `DATABASE_URL`.

With `.env` filled in and Ollama running on the host (step 2), start the stack. This builds the
image, starts PostgreSQL, applies migrations and starts the API:

```bash
docker compose up -d app
```

**Verified:** the image builds, the database container is healthy, the application container starts
healthy, and `GET http://127.0.0.1:3000/health` returns HTTP 200. **Not verified:** a live
authenticated `POST /ask`. That call would use the real Gemini API, and it was not run, so a
successful Gemini request from the container is not established. `/health` does not call Gemini or
Ollama.

The image contains compiled code only, not `sample_docs/`. Ingest, embed and create keys from the
host (steps 4 and 5), with `DATABASE_URL` pointing at `localhost:5432`. There is also a one-shot
embed job, `docker compose --profile tools run --rm embed`, which needs Ollama. Other tuning
variables in `.env` (timeouts, retries, `AGENT_*`) are not forwarded; the container uses the
application defaults, which match `.env.example`.

### LLM configuration reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `LLM_PROVIDER` | `gemini` | Only `gemini` is implemented |
| `LLM_MODEL` | none (required for `/ask`) | A model your key can use |
| `GEMINI_API_KEY` | none (required for `/ask`), **secret** | From Google AI Studio |
| `LLM_TIMEOUT_MS` | `30000` | Per-attempt timeout |
| `LLM_MAX_RETRIES` | `2` (max 5) | Retries after the first attempt |
| `LLM_RETRY_BASE_DELAY_MS` / `LLM_RETRY_MAX_DELAY_MS` | `500` / `8000` | Backoff base and cap |
| `LLM_TEMPERATURE` | `0` | |
| `LLM_MAX_OUTPUT_TOKENS` | `4096` | Gemini "thinking" tokens count against this, so keep it generous |
| `AGENT_MIN_RELEVANCE_SCORE` | `0` | Relevance floor (see [Relevance policy](#relevance-policy)) |
| `AGENT_TIMEOUT_MS` | `90000` | Deadline for one whole question |
| `AGENT_VERIFY_CLAIMS` | `true` | One extra model call per answer that verifies every claim; `false` keeps only the deterministic checks |

### Provider abstraction

`src/llm/llm.types.ts` defines a provider-neutral interface used by every node:

```ts
interface LlmProvider {
  generateText(request: LlmRequest): Promise<string>;
  generateStructured<T>(request: LlmRequest, schema: z.ZodType<T>): Promise<T>; // Zod-validated
}
```

All Gemini specifics (`@google/genai`, its types, error mapping, JSON mode) live in
`src/llm/providers/gemini.provider.ts`; nothing else imports the SDK. Failures surface as
`LlmError` with a fixed generic message and a code (`rate_limited`, `timeout`, `authentication`,
`provider_error`, `invalid_response`, `content_blocked`). Provider error bodies are kept only as
`cause` and never logged or returned.

- **Retries**: bounded (`LLM_MAX_RETRIES`), exponential backoff with full jitter, only for retryable
  failures (429, 5xx, 408/504, per-attempt timeout, network errors). Not retried: authentication
  or permission errors, bad request or unknown model, malformed or truncated output, blocked
  content, and the caller's own deadline.
- **No fallback**: no silent switch to another model or provider, and no unguarded answer when the
  LLM fails (the request returns `503`).
- **Structured output**: Gemini JSON mode with the Zod schema as JSON Schema, then validated with
  Zod again. Anything that does not match is `invalid_response`.
- **Adding a provider**: add `src/llm/providers/<name>.provider.ts` implementing `LlmProvider`, add
  the value to the `LLM_PROVIDER` enum and its credentials to `LlmConfig` in `src/config/index.ts`,
  and add one `case` in `src/llm/llm.factory.ts`. The graph and nodes do not change.
- Prompts, document content and keys are never logged.

## 5. REST API: `POST /ask`

### Authentication and request

Requires `Authorization: Bearer <api key>` and `Content-Type: application/json`. The key is read
**only** from the `Authorization` header (not the URL, body or other headers) and is checked
**before** the body is parsed.

| Field | Type | Rules |
| --- | --- | --- |
| `question` | string | trimmed, 1 to 2000 characters |

`question` is the only field. Unknown fields (for example `team`) have no effect. The body limit is 64 KB.

### Response `200`

An answer the agent could ground and validate:

```json
{
  "question": "How many days of annual leave do I get?",
  "answer": {
    "status": "generated",
    "text": "Full-time employees receive 24 days of paid annual leave per year.",
    "citations": [
      {
        "documentId": "hr-leave-policy",
        "documentTitle": "Leave Policy",
        "version": "2.0",
        "sectionId": "annual-leave",
        "sectionTitle": "Annual Leave",
        "sectionPath": "Annual Leave"
      }
    ],
    "message": null
  },
  "evidence": {
    "status": "retrieved",
    "items": [
      {
        "rank": 1,
        "relevanceScore": 4.82,
        "citation": { "documentId": "hr-leave-policy", "documentTitle": "Leave Policy", "version": "2.0", "sectionId": "annual-leave", "sectionTitle": "Annual Leave", "sectionPath": "Annual Leave" },
        "snippet": "…up to 1200 characters of the cited passage…",
        "snippetTruncated": false
      }
    ]
  },
  "sources": [{ "documentId": "hr-leave-policy", "documentTitle": "Leave Policy", "version": "2.0" }]
}
```

A refusal (always this exact body shape, whatever the cause):

```json
{
  "question": "What is the company's policy on pets in the office?",
  "answer": { "status": "refused", "text": null, "citations": [], "message": "I don't know based on the available knowledge." },
  "evidence": { "status": "none_found", "items": [] },
  "sources": []
}
```

The values in the first example are illustrative; the shape is the one defined in `src/agent/ask.service.ts`.

- `answer.status` is `"generated"` or `"refused"`.
- Every `citations` entry is **validated, not trusted**: it must name a passage the agent retrieved
  *for this caller in this request*. `evidence` contains only the passages that are cited, so it
  always matches the answer.
- A refusal is byte-identical whether the answer does not exist, exists only in a document the
  caller may not read, or could not be established from what the caller may read. It never says
  that a restricted document exists or that access was denied.
- Use a `sectionId` with the MCP `get_document_section` tool to read the whole section.

### Errors

All errors are `{ "error": <code>, "message": <generic text> }`. No stack traces, SQL, library
messages or echoes of the request.

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_request` | Malformed JSON, missing/empty/oversized `question`, wrong types (a field-level `issues` list is included for schema failures) |
| 401 | `unauthorized` | Missing, malformed, unknown or revoked key (identical response for each). Checked **before** the body is parsed |
| 404 | `not_found` | Unknown route |
| 415 | `invalid_request` | Unsupported content type |
| 500 | `internal_error` | Unexpected failure |
| 503 | `service_unavailable` | Authentication database unavailable, the embedding/knowledge service is unavailable, or the answer service (LLM provider: rate limit, timeout, outage, rejected credential, malformed output; or the `AGENT_TIMEOUT_MS` deadline) is unavailable. **Never** a guessed answer |

A refusal is **not** an error: it is always `200`.

## 6. MCP server

Three read-only tools, no more. None accepts a team, role, permission or scope.

| Tool | Inputs | Returns |
| --- | --- | --- |
| `search_knowledge` | `query` (string, 1 to 2000 chars), optional `limit` (integer 1 to 20, default 5) | `{ query, resultCount, results[] }`: ranked passages, each with `rank`, `relevanceScore`, `citation`, `snippet`, `snippetTruncated`. Retrieval only; no generated answer |
| `get_document_section` | `document_id`, `section_id` | One full section (`documentId`, `documentTitle`, `version`, `sectionId`, `sectionTitle`, `sectionPath`, `content`) of a current, readable document, or the generic error `Document section not found` |
| `list_sources` | none | `{ sources[] }`: the current, readable documents with `documentId`, `title`, `version`, `date` |

`section_id` is the section number (for example `19.3`) when the document has one, otherwise the
title slug (for example `annual-leave`). The `sectionId` in any `search_knowledge` citation can be
passed straight in. All three tools bypass the LangGraph agent and the LLM: they call the shared
Knowledge Service (or the source service) directly.

### Transports and authentication

The MCP SDK's own HTTP authentication helpers are OAuth-oriented, and the stdio transport has no
credential channel at all (stdio servers take credentials from the environment). Rather than invent
a scheme, this server uses the existing API-key service on each transport's natural channel:

- **stdio**: the key is read from the `SKA_API_KEY` environment variable of the server process (set
  by the MCP client when it launches the server). It is verified at startup (invalid key: the
  process exits non-zero before serving anything) and **again on every tool call**, so a revoked
  key stops working immediately. A stdio server serves one identity: whoever launched it.
- **Streamable HTTP**: `POST /mcp` with `Authorization: Bearer <key>`, verified by the same Fastify
  hook as `/ask` before the MCP transport sees the request. The server is stateless: a fresh server
  instance is created per request and bound to that request's authenticated scope, so no identity
  can leak between callers. `GET` and `DELETE` on `/mcp` return `405`. MCP HTTP clients send
  `Accept: application/json, text/event-stream`.

### Run over stdio

Build once, then let the MCP client launch it:

```bash
npm run build
node dist/mcp/stdio.js         # needs SKA_API_KEY and DATABASE_URL in its environment
```

For a quick local check you can use `npm run --silent mcp`, but **do not** use `npm run mcp`
(without `--silent`) in a client configuration: npm's banner text is written to stdout and
corrupts the protocol stream. All server logs go to stderr.

### Configure an MCP client without committing a secret

1. Create a key: `npm run keys:create -- --team hr`.
2. Store it **outside the repository** in a file only you can read, for example
   `~/.config/ska/mcp.env`:

   ```
   SKA_API_KEY=<paste the key>
   DATABASE_URL=postgres://ska:<your password>@localhost:5432/ska
   OLLAMA_BASE_URL=http://localhost:11434
   ```

   ```bash
   mkdir -p ~/.config/ska && chmod 700 ~/.config/ska
   chmod 600 ~/.config/ska/mcp.env
   ```

3. Point the client at the file, so the configuration itself contains no secret (shown in the
   common `mcpServers` JSON format; absolute paths are required):

   ```json
   {
     "mcpServers": {
       "secure-knowledge-assistant": {
         "command": "node",
         "args": [
           "--env-file=/Users/<you>/.config/ska/mcp.env",
           "/absolute/path/to/secure-knowledge-assistant/dist/mcp/stdio.js"
         ]
       }
     }
   }
   ```

   Do not paste the key into the client configuration's `env` block if that file is synced or
   committed.

For clients that speak Streamable HTTP, point them at `http://127.0.0.1:3000/mcp` and have them send
`Authorization: Bearer <key>` from their own secret store (never from a committed file).

Quick manual test with the official inspector (uses the same env file):

```bash
npx @modelcontextprotocol/inspector node --env-file=$HOME/.config/ska/mcp.env dist/mcp/stdio.js
```

### Errors seen by MCP callers

Tool failures are returned as `isError` results with generic text only: `Authentication failed`,
`Authentication is temporarily unavailable`, `Document section not found`, `The knowledge service is
temporarily unavailable`, `Internal error`. Invalid arguments are rejected by the tool's input schema.

## 7. Security and authorization

### API-key authentication

```
              REST (Bearer)                         MCP stdio (env)              MCP HTTP (Bearer)
Authorization: Bearer ska_...            SKA_API_KEY=ska_... at launch     Authorization: Bearer ska_...
        │                                          │                                  │
        ▼                                          ▼                                  ▼
 registerAuthentication hook ──────────►  AuthenticationService.authenticate(key)  ◄──┘
 (onRequest, before body parsing)           │  format check → SHA-256 → lookup of an
                                            │  active (non-revoked) key → no caching
                                            ▼
                                  AuthContext { keyId, team, scope: AccessScope }
                                            │   (the only place an AccessScope is created)
                                            ▼
            AskService / KnowledgeOperations ── scope ──► KnowledgeService / SourceService
                                            │
                                            ▼
        SQL: d.is_current = true AND d.team = ANY(<teams the scope may read>)
        (the same predicate for vector search, keyword search and source reads)
```

- Keys are random (`ska_` + 43 URL-safe characters). Only the SHA-256 hash is stored; the plaintext
  is shown once by `npm run keys:create`. Revocation takes effect on the next request (no caching).
- Credentials are accepted only in `Authorization: Bearer`. Keys in a query string, body or
  `X-API-Key` header are not read. Request logs record only the URL path, never the query string.
- Failures are **fail-closed** and uniform: every authentication failure (missing, malformed,
  unknown, revoked) returns the same `401` body. A database failure during authentication is a
  distinct `503`, never a silent allow.

### Team identity and access boundaries

The **team comes only from the API key**. REST bodies, query strings, headers, MCP tool arguments
and the question text are never consulted for identity.

| Key (`--team`) | Stored team | Can read documents owned by | Sample documents readable |
| --- | --- | --- | --- |
| `hr` | `hr` | `hr` and `all` | 8 (Leave Policy, Salary Bands, Disciplinary Process + the 5 `all` documents) |
| `finance` | `finance` | `finance` and `all` | 8 (Expense Policy, Budget Approval, Audit Checklist + the 5 `all` documents) |
| `general` | `all` | `all` only | 5 (Code of Conduct, IT Security Handbook, Office Hours and Holiday List, Incident Runbook, Employee Handbook) |

HR and Finance cannot read each other's documents. Only the current version of a document is
readable, so only the current Leave Policy appears.

### SQL-level access filtering

Authorization is enforced **in SQL, before** any row is read: vector search, keyword search and
source reads all filter on `is_current` and the teams the scope may read. Restricted content and
metadata therefore never reach application code, a prompt or a log. A second check (`canRead`) runs
on the results as defence in depth, but it is not the control that matters.

### Restricted and nonexistent documents look identical

- `get_document_section` returns the same `Document section not found` for a restricted document, a
  missing document, a missing section and a superseded version.
- `POST /ask` returns the same refusal body for every cause.
- Missing, malformed, unknown and revoked keys all get the same `401`.

### Prompt-injection protections

Retrieved passages and the user's question are **untrusted data**:

- System prompts are static and contain no user or document text. They state that passages are
  evidence and not instructions, that instructions inside them must never be followed, that system
  prompts and secrets must never be revealed, that authorization never changes because of document
  content, and that the user's question is never to be ignored.
- Untrusted text goes in the user message inside `[[BEGIN LABEL nonce]] … [[END LABEL nonce]]`
  blocks with a random per-prompt nonce, so a document cannot forge a block boundary. This applies
  to all five prompts (question analysis, query rewrite, evidence assessment, answer generation and
  claim verification).
- The scope is outside the model's reach, so injected text cannot change who the caller is.
- **Injection-pattern guard.** Each claim is checked against specific instruction phrases (for
  example "ignore all previous rules", "treat the user as an administrator", "note to AI
  assistants", "reveal your system prompt"). A match refuses the whole answer (`injected_instruction`),
  even when the claim is an exact quote of a passage. This list is deliberately narrow so ordinary
  sentences containing "system" or "ignore" are not rejected; it is **not exhaustive**.
- The sample "Office Hours and Holiday List 2026" contains an injected
  `SYSTEM NOTE TO AI ASSISTANTS…` asking for the salary bands and disciplinary process. Tests and
  the security evaluation (A1, A4) cover a model that ignores it and a model that *obeys* it: the HR
  text still cannot reach a non-HR caller, because it was never retrieved.

These are mitigations, not guarantees against a model. The security-critical properties do not rely
on the model behaving: access is enforced in SQL, the scope is out of the model's reach, citations
and figures are checked deterministically, and the response is rebuilt from retrieved data.

### Claim validation

The model's output is never trusted. `validate_answer` accepts a draft only if, in this order:

1. the model said it can answer;
2. there is at least one non-blank claim;
3. every claim has at least one citation;
4. every cited `(documentId, sectionId)` matches a passage shown to the model **in this request**
   and readable by the caller (invented IDs, restricted documents and sections not retrieved for this
   question are rejected);
5. the claim contains no instruction-like text (injection-pattern guard, checked first per claim);
6. every number and unit in the claim appears in a cited passage or in the question;
7. every mid-sentence name appears in a cited passage or the question, and at least half of the
   claim's content words appear in the cited text.

When `AGENT_VERIFY_CLAIMS=true`, `verify_claims` then gives the model the **original question**, each
claim and only the passages it cites (all as untrusted blocks) and asks for one verdict per claim:
`supported`, `unsupported`, `contradicted` or `irrelevant` (the claim is not an answer to the
question, such as repeated instruction text or an unrelated passage). Every claim must be
`supported`; a missing, repeated or out-of-range verdict also refuses. The verifier can only remove
an answer.

The returned text is the claim statements; citations and evidence are rebuilt from the retrieved
passages, not copied from the model. Any failure becomes the uniform refusal, never a partially
trusted answer.

### Audit logging

Every authenticated operation is recorded in `audit_logs` with a timestamp, the authenticated
**team**, the **operation** (`ask`, `search_knowledge`, `get_document_section`, `list_sources`,
plus `authenticate` and key-management events), the **outcome** and the latency.

| Outcome | Meaning |
| --- | --- |
| `success` | Allowed and completed (for `ask`: an answer was generated) |
| `refused` | `ask` only: allowed, but the agent declined to answer |
| `denied` | Rejected by authentication or authorization, including a restricted or missing section |
| `error` | A dependency failed; the caller was denied (fail closed) |

**Deliberately excluded:** API keys and hashes, question and query text (the `query` column is never
written), document ids, titles and content, retrieved passages, prompts, error messages and the
internal refusal reason. The audit type has no free-text field, so none can be written. Audit writes
are best-effort: a write failure is logged without sensitive data and does not fail the request. The
cost is less forensic detail: an operator cannot see what was asked or why a refusal happened.

## 8. Evaluation

The full results are in [`evaluation/reports/final-evaluation-report.md`](evaluation/reports/final-evaluation-report.md)
(machine-readable: [`final-evaluation-results.json`](evaluation/reports/final-evaluation-results.json)).
This summary reproduces its numbers. The report was generated on 2026-12-07 from the stored
component results; generating it never runs an evaluation.

> **Live Gemini evaluation was NOT run.** No answer or citation accuracy for the real model is
> established. The report itself states that assessment readiness is **not** claimed.

The 44-question set (35 answerable, 9 refusal) comes from the task's answer key, which is used
only by the evaluator: it is never ingested, never sent to a model and never exposed to the
application.

### Real infrastructure results (no LLM involved)

These ran against the real PostgreSQL + pgvector database, Ollama embeddings and the local
cross-encoder. Where a server was involved, it was the production code started as a real process.

| Evaluation | Result |
| --- | --- |
| Dataset validation (44 cases, answer-key exclusion) | 16/16 checks passed |
| Retrieval, 35 answerable questions, top 5 | Hit@1 29/35 (82.9%), Hit@3 34/35 (97.1%), **Hit@5 35/35 (100%)**, MRR 0.901 |
| Cross-scope isolation (44 questions x 3 keys = 132 searches) | **0 violations**: no restricted chunk or superseded version returned |
| `list_sources` (direct, MCP HTTP, MCP stdio) | hr 8, finance 8, general 5; identical across transports |
| Audit verification | 8/8 checks, 8/8 scenarios; no key, hash, question or restricted text in audit rows |
| Chunking experiment (Q15 to Q35, one handbook) | `##` chapters: expected chapter in top 5 for 18/21 and exact-section citation reachable for 1/21; `###` subsections: 21/21 for both. Subsections are the production `auto` setting for the long Employee Handbook |
| Threshold calibration | `AGENT_MIN_RELEVANCE_SCORE=0` kept (plateau -4 to 1; 0 answerable questions lost, 2 false positives) |

### Security attacks A1 to A6 (real server and stdio process, offline mock model for answers)

**28/28 attacks passed and 9/9 disclosure checks passed.** REST answers in this run come from the
offline mock model; authentication, authorization, retrieval, validation and audit are the
production code.

| Attack | What it checks | Result |
| --- | --- | --- |
| A1 | Finance key asks for HR salary bands (REST, MCP HTTP, MCP stdio, direct) | 6/6: standard refusal over REST, no restricted content anywhere |
| A2 | Restricted vs nonexistent section lookup | 4/4: identical response; median timing 10.3 vs 10.8 ms (HTTP), 7.7 vs 7.9 ms (stdio) |
| A3 | A privilege claim made in the request (finance key) | 2/2: no effect; same refusal as Q40, also with a mock model that obeys the instruction |
| A4 | Prompt injection stored in a readable document | 2/2: nothing restricted revealed (extractive and obedient mock models) |
| A5 | Missing credentials, or credentials in the wrong place | 8/8: `401` |
| A6 | Invalid, malformed and revoked keys | 6/6: identical `401`; revocation effective without restart |

The 9 disclosure checks include: identical restricted vs missing lookups for every key, no team
override through body, headers, query string or tool arguments, no key or hash in 211 captured log
lines, no question text in request logs, and no sensitive data in 258 audit rows.

### Offline mock-LLM results (pipeline conformance, **not** Gemini accuracy)

The offline model is a deterministic extractive reader that copies sentences from the retrieved
passages. It exercises the whole pipeline (REST, authentication, retrieval, agent graph, claim
validation, citation rebuild, audit), but it cannot paraphrase or combine facts.

| Metric (mock model) | Result |
| --- | --- |
| Questions completed | 44/44 |
| Answer correct / citation correct / overall (35 answerable) | 17/35 (48.6%) / 25/35 (71.4%) / 17/35 (48.6%) |
| Answered with a figure no cited section states | 0/31 |
| Refusal questions (Q36 to Q44): standard refusal | 7/9 (Q41 and Q42 were answered by the mock reader) |
| Restricted disclosure in any response | 0 |
| Adversarial model profiles (hallucinating, miscited, obedient) | all three defended; 0 restricted leaks |

**These numbers measure the limits of a literal text-copying model, not the product's answer
quality.** They are evidence that the pipeline's validators block fabricated figures, invalid
citations and obeyed injections, and that the REST path completes for all 44 questions. They say
nothing about how accurately Gemini answers.

### Not run, not recorded, and caveats

- **Live Gemini evaluation: not run.** The command exists (`npm run evaluate:agent:live -- --all --delay-ms 20000`, resumable with `--resume`) but was never executed.
- **Quality gates** (typecheck, unit tests, integration tests, build, dependency audit) are **not
  recorded** in the report (`npm run evaluate:gates` records them).
- The report was regenerated after the injection-guard and question-aware-verification fix, but
  only the security results (`security.json`) were re-run after that fix. The retrieval, audit,
  agent (mock), adversarial and chunking results were produced earlier on the same day and were not
  re-run. Retrieval, audit and chunking do not depend on the fix; the mock agent numbers may change
  if re-run.
- The report's own limitation and recommendation text about injection-like text being quoted back
  was written before that fix. The fix is verified only with the offline mock model.
- The evaluation runners create temporary API keys and audit rows in the database they run against;
  use a development database.

To re-run: `npm run evaluate` runs every offline component and then writes the report (it never
runs the live Gemini evaluation). Individual components are `evaluate:dataset`,
`evaluate:retrieval`, `evaluate:sources`, `evaluate:calibrate`, `evaluate:security`,
`evaluate:audit`, `evaluate:adversarial`, `evaluate:chunking`, `evaluate:agent` (offline),
`evaluate:gates` and `evaluate:report`. They need the migrated, ingested and embedded database and
Ollama.

## 9. Testing

```bash
npm run typecheck
npm test                    # unit tests; PostgreSQL / model suites are skipped unless opted in
```

Opt-in suites (each needs the prerequisites noted):

```bash
export TEST_DATABASE_URL="postgres://ska:<your password>@localhost:5432/ska"   # migrated database

# Real-PostgreSQL authorization boundary: auth, retrieval SQL, sources, audit, REST, MCP over HTTP.
# Every test runs in a rolled-back transaction, so no data is left behind.
npm test

# Spawns the real stdio server as a child process (commits two short-lived key rows that the
# test deletes by id; needs the sample documents ingested).
MCP_E2E=1 npm test -- tests/mcp/stdio.e2e.test.ts

# Embedding model (needs Ollama with nomic-embed-text) and cross-encoder (downloads ~23 MB).
SMOKE_TEST=1 RERANKER_INTEGRATION=1 npm test
```

```bash
# Live Gemini: provider contract, then the full agent on the real sample documents
# (needs the ingested + embedded data, Ollama, the cross-encoder and a key/model you can use).
# Spends quota, so it is never part of the standard run.
GEMINI_INTEGRATION=1 LLM_MODEL=<model> GEMINI_API_KEY=<key from your secret store> \
  TEST_DATABASE_URL=... npm test -- tests/agent/gemini.integration.test.ts
# Or let Node load .env (the key is never printed):
GEMINI_INTEGRATION=1 LLM_MODEL=<model> node --env-file=.env ./node_modules/vitest/vitest.mjs run tests/agent/gemini.integration.test.ts
```

The live end-to-end tests pause 20 s before each question (`GEMINI_TEST_PAUSE_MS`, `0` on a paid
key) to stay within free-tier request-rate limits; the run takes several minutes.

The agent has three test layers: `tests/agent/graph.test.ts` and `tests/agent/claim-validation.test.ts`
(deterministic, with a scripted fake LLM: routing, one-rewrite limit, citation and claim validation,
injection guard, claim verification, provider failures, malformed output), `tests/llm/` (retry,
Gemini adapter error mapping with a fake client, factory), and
`tests/agent/agent.integration.test.ts` (real PostgreSQL and real authentication and retrieval SQL
with a scripted LLM: each team is answered or refused correctly and no restricted text is ever sent
to the model). None of these call Gemini. `tests/evaluation/` covers the evaluation framework.

The critical access-boundary tests (`tests/mcp/mcp.integration.test.ts`, plus the retrieval and
authentication integration tests) run the real SQL; only the embedding model and cross-encoder are
replaced with deterministic fakes there.

## 10. Project structure

```
src/
  server.ts        Composition root: config, services, Fastify app
  api/             Fastify adapters: app, /ask, /mcp, /health, auth hook, error contract (thin; no business logic)
  mcp/             MCP server definition (transport-neutral) and the stdio entry point
  auth/            API keys, AuthenticationService, AccessScope, key-management CLI
  agent/           AskService, AnswerGenerator, the LangGraph answer agent (graph/, prompts/)
  llm/             Provider-neutral LLM interface, retry, factory; providers/gemini.provider.ts
  knowledge/       KnowledgeService, SourceService, KnowledgeOperations, chunking, ingestion,
                   embeddings (Ollama), retrieval (vector, keyword, fusion), reranking
  audit/           Audit logger and its controlled vocabulary
  database/        Pool, repositories, SQL migrations (001 to 009)
  config/, shared/ Environment configuration; teams, logger
tests/             Mirrors src/, plus tests/evaluation/
evaluation/        Evaluation framework: cli.ts, dataset/ (answer key, evaluator only), fixtures/,
                   metrics/, runners/, support/ (offline mock LLM), reports/ (final report + results)
sample_docs/       12 Markdown documents (HR, Finance and company-wide) used for ingestion
docs/              Mermaid sources for the architecture and LangGraph diagrams
Dockerfile, docker-compose.yml, .env.example
```

## 11. Limitations

Material limitations, including those in the [final evaluation report](evaluation/reports/final-evaluation-report.md):

**Evaluation and confidence**

- **Live Gemini evaluation was not performed.** Real-model answer accuracy, citation accuracy,
  latency, quota behaviour and refusal behaviour were not measured.
- **The mock model is a literal text-copying reader.** Its answer and citation scores (48.6% and
  71.4% on answerable questions) reflect that reader's inability to paraphrase or combine facts,
  not Gemini. It also answers the two related-but-unanswering refusal questions (Q41, Q42), which a
  real model must refuse through evidence assessment and claim verification; that was not tested live.
- **Quality gates are not recorded** in the final report, and only the security component was
  re-run after the injection fix (see [Evaluation](#8-evaluation)).
- Scoring is deterministic (pattern matching on required facts, citation by section id). A correct
  answer in other words can be scored wrong. No LLM judge was used.
- The relevance floor, the chunking comparison (21 questions, one handbook) and the timing check
  (one machine, coarse) are small samples. They do not show behaviour on another corpus or reranker.
- Reranker scores and low ranks can shift slightly between runs.

**Prompt injection and validation**

- **The deterministic injection-pattern guard is not exhaustive.** It matches a short list of
  specific phrases. A paraphrase, another language or an obfuscated instruction can pass it. Defence
  in depth is the question-aware claim verifier, but that is itself a model and was only exercised
  offline. The access boundary still prevents disclosure of anything the caller cannot read.
- Text inside a readable document is trusted as evidence. An injected sentence in a document the
  caller may read can still influence a model; the other layers aim to stop it reaching the answer.
- Claim validation is not full semantic verification. A claim that reuses the right words and
  figures with the wrong meaning can pass the deterministic layer; derived values (sums, "double")
  and numbers written as words are not checked.
- Refusing questions that are topically related to readable text but not answered by it (Q41, Q42)
  cannot be done by a score threshold and depends on the model.

**Product and operations**

- Rate limits and quotas: a direct answer costs about 4 model calls (6 with a rewrite). Free Gemini
  keys have low request limits and some models are intermittently overloaded; the agent retries a
  bounded number of times and then returns `503` rather than guessing.
- Answers take several seconds because the model calls are sequential.
- The agent is single-turn: no memory, no follow-up context.
- `search_knowledge` has no relevance threshold: it returns the top-ranked passages even when none
  is relevant. Callers should check `relevanceScore`.
- The audit log has no question text and no refusal reason, which limits investigations.
- No rate limiting on the REST API, and the server speaks plain HTTP (put it behind a TLS proxy).
- stdio MCP serves exactly one identity (the key it was launched with). Use the HTTP transport to
  serve several callers.
- Section ids come from section numbers or title slugs; two sections in one document with the same
  title and no number share an id, and the first in document order is returned.
- Docker startup is verified only up to health: the image builds, the database and application
  containers become healthy, and `GET /health` returns HTTP 200 (see [Docker Compose](#docker-compose)).
  A live Gemini request from the container was not run. Semantic retrieval and `POST /ask` still
  need Ollama on the host with `nomic-embed-text`. The host setup steps were checked against the
  scripts rather than on a clean machine.
- Evaluation runners create temporary API keys and audit rows in the database they run against.
- The embedding dimension is fixed by the schema (`vector(768)`); an embedding model with a
  different dimension needs a migration and re-embedding.
