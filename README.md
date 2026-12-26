# dotnet-context-mcp

[![npm version](https://img.shields.io/npm/v/dotnet-context-mcp.svg)](https://www.npmjs.com/package/dotnet-context-mcp)
[![npm downloads](https://img.shields.io/npm/dt/dotnet-context-mcp.svg)](https://www.npmjs.com/package/dotnet-context-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub Release](https://img.shields.io/github/v/release/sayinbrahim/dotnet-context-mcp)](https://github.com/sayinbrahim/dotnet-context-mcp/releases)
[![Release](https://github.com/sayinbrahim/dotnet-context-mcp/actions/workflows/release.yml/badge.svg)](https://github.com/sayinbrahim/dotnet-context-mcp/actions/workflows/release.yml)

A solution-aware MCP server for .NET — eleven Roslyn-powered tools that give Claude Code structured, symbol-level access to your DbContexts, entities, migrations, relationships, DI registrations, aggregate health analysis, and custom JSON-defined analyzer rules. Published on npm.

> **Status**: v0.3.1 is the stable npm release; v0.4.0 is in alpha. 11 tools. Looking for early adopters and real-world feedback from teams running multi-context EF Core projects. Issues and PRs welcome.

## What it does

When Claude Code works on .NET projects, it reads files one at a time and infers structure. For larger solutions, this is slow and lossy.

This MCP server gives Claude **structured, Roslyn-backed access** to solution-level information. Questions like "what DbContexts exist", "what does this migration actually do", or "how are User and Order related" become single tool calls instead of multi-file searches.

## Two ways to use

**Local (free, open source)** — Install via npm, run on your machine:
```
npm install -g dotnet-context-mcp
```

**Hosted (managed, $19/dev/month, beta)** — Zero setup, always up-to-date, team-shared:

- [Start Beta →](https://buy.polar.sh/polar_cl_Abth9SqpwUWe3BX5sfzRw0FRBryqNYQoc3Ezi0q6xAR)
- Or read more: [Landing page](https://sayinbrahim.github.io/dotnet-context-cloud/)

Both provide the same 11 MCP tools. Hosted adds:
- No local install / .NET SDK needed
- Team-shared endpoint (one URL, many developers)
- Always latest version
- Priority email support

## Architecture

Two-layer bridge MCP design:

- **TypeScript MCP layer** (~270 lines): Handles MCP protocol, spawns subprocess, returns structured responses
- **.NET CLI layer** (~2,000 lines C#): Uses the Roslyn Workspace API to load solutions and analyze code symbolically

```
Claude Code (MCP client)
       │  stdio
       ▼
TypeScript MCP Server (src/index.ts)
       │  spawns
       ▼
.NET CLI (cli/DotnetContextMcp.Cli) — published binary or dotnet run
       │  uses
       ▼
Roslyn (Microsoft.CodeAnalysis) — loads .sln, analyzes symbols/syntax
       │  reads
       ▼
Your .NET solution (DbContexts, entities, migrations)
```

## Available tools

| Tool | Description |
|------|-------------|
| `echo` | Connectivity test |
| `list_dbcontexts` | Discover all DbContext classes in the solution |
| `list_entities` | List DbSet properties and entity metadata (optionally filtered by DbContext) |
| `list_migrations` | Migration history with timestamps and owning context |
| `analyze_migration` | Detailed Up/Down operations for a specific migration (13 operation types) |
| `find_relationships` | Entity relationships: navigation properties, foreign keys, cardinality (OneToMany, ManyToOne, OneToOne, ManyToMany) |
| `find_dbcontext_dependencies` | Analyze DbContext dependency injection registrations across the solution: registration method (AddDbContext, AddDbContextPool, AddDbContextFactory), provider (SqlServer, Npgsql, Sqlite, etc.), connection string source, lifetime, and location (file + line). |
| `analyze_solution_health` | Comprehensive EF Core health report for the solution. Composes all other analyzers into an aggregate view: DbContext + entity + migration + registration + relationship counts. Detects 5 issue categories (multi-context registration, hardcoded connection strings, unregistered DbContexts, missing migrations, many-to-many complexity). Returns health score (0-100), grade (A-F), and actionable recommendations. |
| `analyze_migration_safety` | Checks one migration file against 15 rules (EFMS001-EFMS015): dropped columns and tables, destructive raw SQL, index builds and constraints that block a live table, renames, migrations created on parallel branches, missing defaults, truncation, empty `Down()`, and more. |
| `get_solution_safety_report` | Runs the same rules across every migration in the solution and returns a safety score (0-100), a grade (A-F), and the top issues per DbContext. |
| `run_custom_analyzers` | Discovers and runs custom JSON-defined analyzer rules from `.dotnet-context-mcp/plugins/*.json` or referenced from `dotnet-context-mcp.config.json`. Supports 3 rule types: name-regex, entity-count, operation-forbidden. Returns issues with severity, message, and affected items. |

## Custom Analyzer Plugins (v0.2.0)

You can define your own rules with JSON. Drop plugin files into
`{solution-root}/.dotnet-context-mcp/plugins/*.json` and they'll be
auto-discovered by `run_custom_analyzers` and (optionally)
`analyze_solution_health`.

Example plugin:

```json
{
  "name": "Team Naming Conventions",
  "version": "1.0.0",
  "rules": [
    {
      "id": "TEAM001",
      "target": "dbcontext",
      "check": "name-regex",
      "pattern": "^[A-Z][a-zA-Z]*DbContext$",
      "severity": "warning",
      "message": "DbContext '{name}' must be PascalCase ending in 'DbContext'"
    },
    {
      "id": "TEAM002",
      "target": "dbcontext",
      "check": "entity-count",
      "operator": "less-than-or-equal",
      "value": 30,
      "severity": "info",
      "message": "DbContext '{name}' has {count} entities. Consider splitting at 30+."
    },
    {
      "id": "TEAM003",
      "target": "migration-operation",
      "check": "operation-forbidden",
      "operationType": "DropTable",
      "severity": "error",
      "message": "DropTable in '{migrationName}' requires DBA approval"
    }
  ]
}
```

See full plugin documentation in the [docs site (coming soon)]().

## Platform support

| Platform | RID | Status |
|---|---|---|
| Windows x64 | `win-x64` | Tested |
| Linux x64 | `linux-x64` | Binary built, untested in production |
| macOS x64 (Intel) | `osx-x64` | Binary built, untested in production |
| macOS ARM64 (Apple Silicon) | `osx-arm64` | Binary built, untested in production |

**Current limitation:** loading a solution needs a .NET SDK that can build it on the same machine. `analyze_migration_safety` reads a single file and does not load the solution.

## Installation

### Quick install (recommended)

```bash
claude mcp add dotnet-context-mcp -s user -- npx -y dotnet-context-mcp@latest
```

The `-s user` flag makes this MCP server available globally across all your projects. For project-specific install, omit the flag.

Restart Claude Code (`/exit`, then `claude`) to load the new MCP server.

Verify the server is connected:

```bash
claude mcp list
# Should show: dotnet-context-mcp  ✔ Connected
```

The first tool call may take 5-15 seconds (npm fetches the package and downloads the platform-specific binary). Subsequent calls are 3-4 seconds.

### Zero-Config Setup (Recommended)

Instead of manually adding dotnet-context-mcp to your MCP client's config, use one of:

1. **VS Code / Cursor extension** — [dotnet-context-mcp on Open VSX](https://open-vsx.org/extension/sayinbrahim/dotnet-context-mcp) (auto-detects clients, adds config, provides sidebar tree view)
2. **CLI command** — `npx dotnet-context-mcp@latest init-client` (interactive setup, supports all MCP clients)

Both take under a minute.

### Platform support

Pre-built binaries are automatically downloaded for:
- Windows x64
- Linux x64
- macOS Intel (x64)
- macOS Apple Silicon (arm64)

### Requirements

- Node.js 18+
- Claude Code 2.x
- A .NET SDK that can build your solution
- `tar` command (built-in on macOS/Linux; available on Windows 10+)

### From source (developers)

```bash
git clone https://github.com/sayinbrahim/dotnet-context-mcp.git
cd dotnet-context-mcp
npm install
npm run build:all  # TypeScript + Windows binary
claude mcp add dotnet-context-mcp -- node /absolute/path/to/build/index.js
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup details.

## Usage examples

After installation, just ask Claude Code in plain language:

### Discovering DbContexts

> "List all DbContexts in this solution: C:\path\to\MySolution.sln"

Claude calls `list_dbcontexts` and returns each DbContext's name, namespace, project, and file path.

### Analyzing a migration

> "Analyze the AddOrderRelations migration and tell me if it's safe to deploy"

Claude calls `analyze_migration`, inspects the Up/Down operations (CreateTable, AddForeignKey, AlterColumn, etc.), and gives you an informed answer — not just that a migration exists, but what it actually does.

### Mapping entity relationships

> "What's the relationship between User and Order in TestDbContext?"

Claude calls `find_relationships` and returns the navigation graph: cardinality (OneToMany/ManyToOne), the foreign key column, and whether the relationship is required.

## Check migrations in pull requests

The GitHub Action runs the migration safety rules on the migrations a pull request adds or changes. It marks each issue on its line and lists them all in the job summary. It needs no database or .NET SDK.

```yaml
name: Migration safety
on: pull_request

permissions:
  contents: read

jobs:
  migrations:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 2 # The action compares the pull request with its base branch.
      - uses: sayinbrahim/dotnet-context-mcp@v0.4.0-alpha.8
        with:
          fail-on: error # or warning, or never
```

By default, only errors fail the job: dropped columns, dropped tables, destructive SQL and possible SQL injection. To accept a reviewed migration, let a label turn the failure off. Push a new commit after adding the label, because a re-run keeps the old labels:

```yaml
          fail-on: ${{ contains(github.event.pull_request.labels.*.name, 'migration-reviewed') && 'never' || 'error' }}
```

## Transports

The server supports two transports, selected by CLI flag when launching `build/index.js`. Tool registration is shared — both transports run the same 11 tools, only the connection layer differs.

### Stdio (default)

```bash
node build/index.js
# or explicitly:
node build/index.js --transport stdio
```

This is the existing, unchanged behavior: the server is spawned as a subprocess and speaks MCP over stdin/stdout. This is what `claude mcp add` and the CLI passthrough subcommands use, and it's the only transport in stable use today.

### HTTP (experimental)

```bash
node build/index.js --transport http --port 3000
```

Implements the MCP 2026-07-28 spec's stateless Streamable HTTP transport, exposing a single `POST /mcp` JSON-RPC endpoint. **This is prep work for a future hosted deployment (Cloudflare Workers / Azure Container Apps) — it is not yet meant for production use.** No auth, localhost only.

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": { "name": "echo", "arguments": { "message": "hello http" } }
  }'
```

**Architecture**: the transport is stateless — no session ID is issued or tracked. Each request gets its own `McpServer` and transport, so concurrent requests are independent. Tool definitions live in exactly one place (`src/index.ts`).

### Authentication (optional)

By default, the HTTP transport runs without authentication. For beta deployments, enable API key auth via CLI flag or environment variable:

```bash
dotnet-context-mcp --transport http --port 3000 --api-key YOUR_SECRET_KEY
```

Or via env var (useful for Docker):

```bash
DOTNET_CONTEXT_API_KEY=YOUR_SECRET_KEY dotnet-context-mcp --transport http --port 3000
```

Clients must send the key in the `X-API-Key` header:

```bash
curl -X POST http://localhost:3000/mcp \
  -H "X-API-Key: YOUR_SECRET_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**Do not deploy without authentication on a public network.**

## Docker

Run dotnet-context-mcp as an HTTP server in a container:

```bash
docker pull 4322sayin/dotnet-context-mcp:alpha
docker run -p 3000:3000 4322sayin/dotnet-context-mcp:alpha
```

The container listens on port 3000. Configure via:

- `PORT` env var (default `3000`)

Note: this is the HTTP transport, useful for hosted deployment or dev servers. For local Claude Code / Cursor use, prefer the npm install (stdio transport).

The image is glibc-based (`node:22-slim`) because the bundled .NET CLI is a self-contained `linux-x64` build linked against glibc — it will not run on musl-based images like `node:22-alpine`.

## Known limitations

- **Cold start**: First call takes 3–4 seconds (self-contained binary warm-up). Previously 15–20s with `dotnet run`.
- **.NET SDK required**: tools that load a solution need a .NET SDK that can build it.
- **Non-ASCII paths**: Solution paths with non-ASCII characters may fail. Use ASCII-only paths for now.

## Roadmap

- [x] Phase 1-5: MCP scaffold + Roslyn (list_dbcontexts)
- [x] Phase 6: list_entities
- [x] Phase 7: list_migrations
- [x] Phase 8: analyze_migration (v0.1.1)
- [x] Phase 9: find_relationships (v0.1.2)
- [x] Phase 10: find_dbcontext_dependencies (v0.1.4)
- [x] Phase 11: analyze_solution_health (v0.1.5)
- [x] Phase 12: custom analyzer plugin system (v0.2.0)
- [x] Phase 13: VS Code extension installer (v0.1.0 on Open VSX, VS Code Marketplace pending)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, testing, and PR guidelines.

## Support

- [GitHub Issues](https://github.com/sayinbrahim/dotnet-context-mcp/issues) for bugs
- [Discussions](https://github.com/sayinbrahim/dotnet-context-mcp/discussions) for questions

## License

MIT — see [LICENSE](LICENSE) for details.

## Author

Built by [Halil İbrahim Sayın](https://github.com/sayinbrahim) — Senior .NET Developer at Enerjisa, Ankara.  
Contact: [LinkedIn](https://www.linkedin.com/in/halil-ibrahim-say%C4%B1n-0a8760115/)
