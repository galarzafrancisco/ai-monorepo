# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is Taico

Taico models execution, not life. Core primitives:

- **Task** - Unit of work with an assignee (human or agent). Status changes trigger runtime events.
- **Comment** - Work log inside tasks (discovery, decisions, progress, agent output).
- **Agent** - Harness + LLM/prompt that works on tasks. Always through access-controlled interfaces.
- **Thread** - Coordination when tasks branch into parallel work. Auto-created on subtask creation.
- **Context Block** - Addressable text that can be attached to tasks/threads/projects.
- **Agent Run** - Record of each time an agent works on a task (traceability).

Three doors into the system: REST API, WebSocket (real-time events), MCP. All access-controlled via scopes.

Full details: `docs/PRIMITIVES.md`

## Development

```bash
npm run build:dev     # Cloned -> ready: npm ci + full prod build via nx
npm run dev:[1-5]     # Start backend + both frontends with hot reload
```

Builds are orchestrated by **nx**. `build:dev` and `build:prod` both walk the dep graph and cache by content hash — re-running an already-built workspace returns in ~1s. See [Build System](docs/how-to-guides/build-system.md) for project.json conventions, the `assemble-public` pattern, cache behavior, and troubleshooting. The dependency graph itself lives in [dependencies.md](dependencies.md).

If you hit an "address in use" error, use `npm run dev:[1-5]` to pick a different stack (each has pre-configured ports and its own database via `stack[1-5].env`), or set `UI_PORT`, `LEGACY_UI_PORT`, and `BACKEND_PORT` env vars directly.

## After Making Changes

1. `npm run build:dev` — verify everything compiles
2. `npm run test:e2e` — run end-to-end tests
3. `npm run dev` — verify the app starts and works

## Database Migrations

**CRITICAL:** When creating or modifying TypeORM migrations, you MUST complete ALL steps:

1. **Create the migration file** in `apps/backend/src/migrations/`
   - Name format: `TIMESTAMP-DescriptiveName.ts`
   - Include both `up()` and `down()` methods
   - Make it idempotent (safe to run multiple times)

2. **Register it in `apps/backend/src/app.module.ts`:**
   - Import the migration class at the top of the file
   - Add it to the `migrations` array in timestamp order
   - **This is the most commonly missed step!**

3. **Verify registration** before creating PR:
   ```bash
   grep -r "YourMigrationClassName" apps/backend/src/app.module.ts
   ```
   If this returns nothing, the migration is NOT registered and will NOT run in production.

4. **Test the migration:**
   ```bash
   npm run zero-to-prod  # Verify it compiles
   npm run dev           # Verify it runs at startup (check logs for "migration" output)
   ```

⚠️ **Common Critical Mistake:** Creating a migration file but forgetting to register it in `app.module.ts`. This causes silent failure - the migration never runs, but CI passes. When entity code deploys expecting columns that don't exist, production breaks. This happened in February 2026 and took down Context MCP for 49 minutes. See `docs/incident-reports/2026-02-13-context-mcp-migration-incident.md` for the full post-mortem.

**Schema Drift Note:** Production DB was created with `synchronize: true` (camelCase columns), while fresh dev DBs use migrations (snake_case columns). When working with existing tables, check the actual production schema before assuming column names.

## Architecture

### Package Structure

```
apps/
├── backend/         # NestJS 11 API server (PostgreSQL + TypeORM)
├── llm-benchmarker/ # LLM benchmark and evaluation tooling
├── ui/              # React 19 + Vite frontend (active development)
├── ui-v1/           # DEPRECATED - only needs to compile
├── worker/          # Current worker runtime
└── worker-v1/       # Legacy worker runtime (being phased out)
packages/
├── adk-session-store/ # PostgreSQL/SQLite Google ADK session services
├── client/            # Generated TypeScript API client package (`@taico/client`)
├── errors/            # Shared error classes and codes
├── events/            # Shared real-time event contracts
├── openapi-sdkgen/    # OpenAPI SDK generation tooling and tests
└── shared/            # Shared generated artifacts used by builds
```

**Important**:
- All UI work should be done in `apps/ui`. The `apps/ui-v1` package is deprecated and only maintained to ensure it compiles.
- Use `apps/worker` for new worker changes. `apps/worker-v1` is legacy and should only be touched for maintenance or migration work.

### Backend Modules

Key modules in `apps/backend/src/`:
- `tasks/` - Task management with MCP gateway
- `threads/` - Conversation thread management
- `agents/` - AI agent management
- `agent-runs/` - Agent execution tracking
- `context/` - Context blocks (prompt content with tags)
- `mcp-registry/` - Model Context Protocol server registry
- `search/` - Search index, embeddings, and hybrid search (see `docs/how-to-guides/search.md`)
- `authorization-server/` - OAuth2/OIDC implementation
- `identity-provider/` - Identity provider integration
- `auth/` + `auth-journeys/` - Authentication flows

### Layered Architecture Pattern

The backend follows strict layering:

```
Controller (HTTP/Transport) → Service (Business Logic) → Repository (Data)
```

**Key principles documented in `/docs/architecture/`:**

1. **Transport Independence**: Services never import HTTP exceptions. They throw domain-specific errors (e.g., `TaskNotFoundError`) that exception filters map to HTTP responses.

2. **Thin Controllers**: Controllers only handle routing, validation, and DTO transformation. All business logic lives in services.

3. **Type Separation**:
   - `dto/http/` - Request/Response DTOs with validation decorators
   - `dto/service/` - Plain TypeScript types (no decorators)
   - `errors/` - Domain-specific error classes

### API Generation Pipeline

OpenAPI artifacts are generated from the backend spec and flow through `packages/openapi-sdkgen`, then into consumable packages:
1. Backend builds and outputs `openapi.json`
2. `openapi-sdkgen` runs generation and validation for SDK artifacts
3. Generated outputs are published/consumed via `packages/client` (and supporting shared artifacts)
4. Frontend and other consumers import these packages for type-safe API calls

## Key Technologies

- **Backend**: NestJS 11, TypeORM, PostgreSQL, Socket.io, MCP SDK
- **Frontend**: React 19 (ui), Vite, React Router 7, Radix UI
- **Testing**: Jest (backend), Vitest (frontend)
- **Real-time**: Socket.io WebSocket gateways per feature

## UI Development

For UI work, read `apps/ui/CLAUDE.md` first. It covers styling (tokens.css), primitives, shell patterns, and feature structure.

## Backend Development

Follow the guides in `/docs/architecture/` and `/docs/review-guides/`. Key documents:
- `controller-responsibilities.md` - Keep controllers thin
- `service-transport-independence.md` - No HTTP exceptions in services
- `dto-mapping-patterns.md` - DTO transformation patterns
- `enum-management.md` - Enum best practices

### Database Migrations

**CRITICAL**: When creating database migrations, you MUST register them in `apps/backend/src/app.module.ts`:
1. Import the migration class
2. Add it to the `migrations` array in chronological order
3. Migrations run automatically on app startup when `migrationsRun: true`

## Documentation

Extensive documentation in `/docs/`:
- `architecture/` - Core architectural decisions and patterns
- `architecture/workspaces.md` - Workspaces (multi-company separation): membership, the `workspace_id` token claim (no workspace in URLs), which tables get `workspace_id`, and the rollout phases
- `review-guides/` - Checklists for entities, DTOs, controllers, MCPs, errors
- `how-to-guides/` - Implementation guides
- `how-to-guides/realtime-events.md` - Real-time domain events, gateway wiring, room topology, and UI sync principles
- `how-to-guides/sign-in-with-chatgpt.md` - The ChatGPT plan provider for threads: where it may be used, the sign-in flow, whose plan pays for a turn, and its limits
- `how-to-guides/thread-timers.md` - Threads agent reminders, recurring schedules, task watchers and the `get_time` tool (user timezone): tools, multi-backend firing, downtime behavior
- `how-to-guides/agent-follow-up-prompts.md` - The optional prompt sent on the same session after an agent's turn: when it runs, how harnesses send it, and how seeded agents get it
- `how-to-guides/self-ship.md` - The `self-ship` tag and `@shipper` agent: how reviewed tasks get merged and closed, failure handling, and how to stop a merge
- `how-to-guides/access-requests.md` - Public /join expressions of interest, admin review (Settings > Access requests), create-account fallback, abuse limits and privacy
- `how-to-guides/github-integration.md` - GitHub connections (token or GitHub App), which connection a repository uses, who sees pull request and issue status, and worker tokens
- `how-to-guides/search.md` - Hybrid search (keyword, fuzzy title, semantic), the search index, pgvector requirements, and search settings
- `DEPLOYMENT.md` - Production deployment with Kubernetes and GitOps workflow

## Licensing

This project is licensed under **PolyForm-Small-Business-1.0.0**. Any license-related references added or modified in this codebase — including `package.json` `"license"` fields, README sections, file headers, or documentation — must use `PolyForm-Small-Business-1.0.0`. Do not introduce MIT, ISC, Apache, or any other license identifier.

## MCP Integration

The project includes MCP (Model Context Protocol) support:
- Tasks MCP endpoint at `/api/v1/tasks/tasks/mcp`
- Claude Code settings in `.claude/settings.json` with MCP enabled
- Stop hook for commenting on transcripts
