import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { runInitClient, InitClientOptions } from "./cli/initClient.js";
import { startHttpTransport } from "./transports/http-transport.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const cliArgs = process.argv.slice(2);

if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
  const { version } = JSON.parse(
    readFileSync(resolvePath(__dirname, "../package.json"), "utf-8")
  ) as { version: string };
  console.log(version);
  process.exit(0);
}

if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
  console.log(`dotnet-context-mcp - MCP server for .NET/EF Core solution analysis

Usage:
  dotnet-context-mcp [options]
  dotnet-context-mcp <subcommand> [args]

Options:
  --transport <stdio|http>  Transport to use (default: stdio)
  --port <number>           Port for HTTP transport (default: 3000)
  --api-key <key>           Require X-API-Key header on HTTP requests (default: no auth)
                            Also settable via DOTNET_CONTEXT_API_KEY env var; --api-key wins.
  --version, -v             Print the version and exit
  --help, -h                Print this help message and exit

Subcommands:
  init-client               Configure an MCP client to use this server
  list-dbcontexts           List EF Core DbContext classes
  list-entities             List EF Core entity classes
  list-migrations           List EF Core migrations
  analyze-migration         Show Up/Down operations for a migration
  list-relationships        List entity relationships
  find-dbcontext-dependencies  Show DbContext DI registrations
  analyze-solution-health   Aggregate EF Core health report
  run-custom-analyzers      Run custom analyzer plugins
  analyze-migration-safety  Run migration safety analyzers on one migration
  get-solution-safety-report  Run migration safety analyzers across the solution
`);
  process.exit(0);
}

if (cliArgs[0] === "init-client") {
  const options: InitClientOptions = {
    client: [],
    remove: cliArgs.includes("--remove"),
    verify: cliArgs.includes("--verify"),
    yes: cliArgs.includes("--yes") || cliArgs.includes("-y"),
  };

  for (let i = 1; i < cliArgs.length; i++) {
    if (cliArgs[i] === "--client" && cliArgs[i + 1]) {
      options.client!.push(cliArgs[i + 1]);
      i++;
    }
  }

  const exitCode = await runInitClient(options);
  process.exit(exitCode);
}

// Subcommands implemented by the bundled .NET CLI. Passing one of these as the
// first argument runs the CLI directly and forwards its JSON stdout, instead of
// starting the MCP stdio server — this lets tools like the VS Code extension's
// sidebar tree view call `npx dotnet-context-mcp@latest <subcommand> ...` and get
// a JSON result back on a normal process exit.
const CLI_PASSTHROUGH_SUBCOMMANDS = new Set([
  "list-dbcontexts",
  "list-entities",
  "list-migrations",
  "analyze-migration",
  "list-relationships",
  "find-dbcontext-dependencies",
  "analyze-solution-health",
  "run-custom-analyzers",
  "analyze-migration-safety",
  "get-solution-safety-report",
]);

if (CLI_PASSTHROUGH_SUBCOMMANDS.has(cliArgs[0])) {
  const projectRoot = resolvePath(__dirname, "..");
  const { command, baseArgs, cwd } = resolveCliCommand(projectRoot);
  const proc = spawn(command, [...baseArgs, ...cliArgs], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.pipe(process.stdout);
  proc.stderr.pipe(process.stderr);
  const exitCode = await new Promise<number>((resolveExit) => {
    proc.on("close", (code) => resolveExit(code ?? 1));
    proc.on("error", (err) => {
      console.error(`[dotnet-context-mcp] Failed to spawn CLI: ${err.message}`);
      resolveExit(1);
    });
  });
  process.exit(exitCode);
}

function resolveCliCommand(projectRoot: string): { command: string; baseArgs: string[]; cwd: string } {
  const platform = process.platform;
  const arch = process.arch;

  let rid: string;
  let exeName: string;

  if (platform === "win32") {
    rid = "win-x64";
    exeName = "DotnetContextMcp.Cli.exe";
  } else if (platform === "linux") {
    rid = "linux-x64";
    exeName = "DotnetContextMcp.Cli";
  } else if (platform === "darwin") {
    rid = arch === "arm64" ? "osx-arm64" : "osx-x64";
    exeName = "DotnetContextMcp.Cli";
  } else {
    throw new Error(`Unsupported platform: ${platform}-${arch}`);
  }

  const binaryPath = resolvePath(projectRoot, "build/cli", rid, exeName);

  if (existsSync(binaryPath)) {
    return {
      command: binaryPath,
      baseArgs: [],
      cwd: projectRoot,
    };
  }

  // Fallback: dotnet run (developer mode, slow but works without a published binary)
  console.error(
    `[dotnet-context-mcp] Binary not found at ${binaryPath}, falling back to 'dotnet run'. Run 'npm run build:cli' to build the binary for faster startup.`
  );
  const cliProjectPath = resolvePath(projectRoot, "cli/DotnetContextMcp.Cli");
  return {
    command: "dotnet",
    baseArgs: ["run", "--project", cliProjectPath, "--"],
    cwd: projectRoot,
  };
}

async function callCli(
  subcommand: string,
  subcommandArgs: string[],
  toolName: string
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const projectRoot = resolvePath(__dirname, "..");
  const { command, baseArgs, cwd } = resolveCliCommand(projectRoot);
  const allArgs = [...baseArgs, subcommand, ...subcommandArgs];

  const result = await new Promise<{ stdout: string; stderr: string; exitCode: number }>(
    (resolveResult, rejectResult) => {
      const proc = spawn(command, allArgs, { cwd });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      proc.on("close", (code) => { resolveResult({ stdout, stderr, exitCode: code ?? -1 }); });
      proc.on("error", (err) => { rejectResult(err); });
    }
  );

  if (result.stderr) {
    console.error(`[${toolName}] CLI stderr:`, result.stderr);
  }

  if (result.exitCode !== 0) {
    return {
      content: [{ type: "text", text: `Error: .NET CLI exited with code ${result.exitCode}\n\nStderr:\n${result.stderr}` }],
      isError: true,
    };
  }

  try {
    const data = JSON.parse(result.stdout);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  } catch {
    return {
      content: [{ type: "text", text: `Error parsing CLI output as JSON:\n\nStdout:\n${result.stdout}\n\nStderr:\n${result.stderr}` }],
      isError: true,
    };
  }
}

const packageJson = JSON.parse(
  readFileSync(resolvePath(__dirname, "../package.json"), "utf-8")
) as { version: string };

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "dotnet-context-mcp",
    version: packageJson.version,
  });

  server.registerTool(
    "echo",
    {
      title: "Echo",
      description: "Echoes the input back to the caller",
      inputSchema: z.object({
        message: z.string().describe("Message to echo back"),
      }),
    },
    async ({ message }) => {
      return {
        content: [
          {
            type: "text",
            text: `Echo from dotnet-context-mcp: ${message}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "list_dbcontexts",
    {
      title: "List DbContexts",
      description:
        "Lists all EF Core DbContext classes found in a .NET solution. Uses Roslyn to analyze the solution and return DbContext class names, namespaces, project names, and file paths.",
      inputSchema: z.object({
        solutionPath: z
          .string()
          .describe("Absolute path to the .sln or .slnx file to analyze"),
      }),
    },
    async ({ solutionPath }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      return callCli("list-dbcontexts", [absolutePath], "list_dbcontexts");
    }
  );

  server.registerTool(
    "list_entities",
    {
      title: "List EF Core Entities",
      description:
        "Lists all EF Core entity classes (DbSet<T> properties) found in a .NET solution. Can optionally filter to a specific DbContext.",
      inputSchema: z.object({
        solutionPath: z
          .string()
          .describe("Absolute path to the .sln or .slnx file to analyze"),
        dbContextName: z
          .string()
          .optional()
          .describe(
            "Optional: filter to a specific DbContext by name (e.g., 'TestDbContext')"
          ),
      }),
    },
    async ({ solutionPath, dbContextName }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      const args = [absolutePath];
      if (dbContextName) args.push("--dbcontext", dbContextName);
      return callCli("list-entities", args, "list_entities");
    }
  );

  server.registerTool(
    "list_migrations",
    {
      title: "List EF Core Migrations",
      description:
        "Lists all EF Core migrations found in a .NET solution, organized by DbContext. Can filter to a specific DbContext. Includes migration ID, name, timestamp, and file path.",
      inputSchema: z.object({
        solutionPath: z
          .string()
          .describe("Absolute path to the .sln or .slnx file to analyze"),
        dbContextName: z
          .string()
          .optional()
          .describe("Optional: filter to a specific DbContext by name"),
      }),
    },
    async ({ solutionPath, dbContextName }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      const args = [absolutePath];
      if (dbContextName) args.push("--dbcontext", dbContextName);
      return callCli("list-migrations", args, "list_migrations");
    }
  );

  server.registerTool(
    "analyze_migration",
    {
      title: "Analyze EF Core Migration",
      description:
        "Returns the detailed Up/Down operations of a specific EF Core migration. Includes operation type (CreateTable, AddColumn, AlterColumn, CreateIndex, AddForeignKey, etc.), affected tables/columns, and a summary count by operation type. Use this after list_migrations to inspect what a particular migration actually does.",
      inputSchema: z.object({
        solutionPath: z
          .string()
          .describe("Absolute path to the .sln or .slnx file to analyze"),
        migrationId: z
          .string()
          .describe(
            "The migration ID to analyze (e.g., '20260627141537_InitialCreate'). Get this from list_migrations output."
          ),
      }),
    },
    async ({ solutionPath, migrationId }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      return callCli("analyze-migration", [absolutePath, migrationId], "analyze_migration");
    }
  );

  server.registerTool(
    "find_relationships",
    {
      title: "Find Entity Relationships",
      description:
        "Returns navigation properties, foreign keys, and relationship types (OneToMany, ManyToOne, OneToOne, ManyToMany) between entities in a specific DbContext. Detects conventions, data annotations, and fluent API configurations.",
      inputSchema: z.object({
        solutionPath: z.string().describe("Absolute path to the .sln or .slnx file"),
        dbContextName: z.string().describe("The DbContext to analyze (e.g., 'TestDbContext')"),
        entity: z.string().optional().describe("Filter to a specific entity name"),
      }),
    },
    async ({ solutionPath, dbContextName, entity }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }

      const args = [absolutePath, dbContextName];
      if (entity) args.push("--entity", entity);

      return callCli("list-relationships", args, "find_relationships");
    }
  );

  server.registerTool(
    "find_dbcontext_dependencies",
    {
      title: "Find DbContext DI Registrations",
      description:
        "Analyzes how DbContexts are registered in Dependency Injection across the solution. Returns registration method (AddDbContext, AddDbContextPool, AddDbContextFactory), provider (SqlServer, Npgsql, Sqlite, etc.), connection string source (Configuration, Hardcoded, EnvironmentVariable), lifetime, and location (file + line number). Use this to understand DbContext lifecycle and configuration across your app.",
      inputSchema: z.object({
        solutionPath: z.string().describe("Absolute path to the .sln or .slnx file"),
      }),
    },
    async ({ solutionPath }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      return callCli("find-dbcontext-dependencies", [absolutePath], "find_dbcontext_dependencies");
    }
  );

  server.registerTool(
    "analyze_solution_health",
    {
      title: "Analyze Solution Health",
      description:
        "Comprehensive EF Core health report for a .NET solution. Composes all other tools into an aggregate view: DbContext count, entity count, migration count, DI registrations, relationship graph. Detects common issues (multi-context registrations, hardcoded connection strings, unregistered DbContexts, missing migrations, many-to-many complexity). Returns health score (0-100), grade (A-F), actionable recommendations, and per-DbContext breakdown. Optionally includes results from custom analyzer plugins when include_custom is true.",
      inputSchema: z.object({
        solutionPath: z.string().describe("Absolute path to the .sln or .slnx file"),
        include_custom: z
          .boolean()
          .optional()
          .describe("Include custom analyzer plugin results in the health report (default: false)"),
      }),
    },
    async ({ solutionPath, include_custom }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }

      const args = [absolutePath];
      if (include_custom) {
        args.push("--include-custom");
      }

      return callCli("analyze-solution-health", args, "analyze_solution_health");
    }
  );

  server.registerTool(
    "run_custom_analyzers",
    {
      title: "Run Custom Analyzer Plugins",
      description:
        "Discovers and executes JSON-defined custom analyzer rules from the solution. Plugins can be placed in {solution-root}/.dotnet-context-mcp/plugins/*.json or referenced from {solution-root}/dotnet-context-mcp.config.json. Supports 3 rule types: name-regex (naming conventions), entity-count (complexity constraints), and operation-forbidden (migration safety). Returns discovered rule issues with severity, message, and affected items.",
      inputSchema: z.object({
        solutionPath: z.string().describe("Absolute path to the .sln or .slnx file"),
      }),
    },
    async ({ solutionPath }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      return callCli("run-custom-analyzers", [absolutePath], "run_custom_analyzers");
    }
  );

  server.registerTool(
    "analyze_migration_safety",
    {
      title: "Analyze Migration Safety",
      description:
        "Runs EF Core migration safety rules EFMS001-EFMS015 (including dropped columns/tables, destructive raw SQL, and index builds, constraints or renames that block or break a live database, and migrations created on parallel branches) against a single migration file. Returns issues with severity (error/warning/info), line numbers, recommended fixes, and EFMS codes. Use before running `dotnet ef database update` to catch data-loss and consistency problems that generic AI code review misses. Line numbers only, no column positions.",
      inputSchema: z.object({
        migrationFile: z.string().describe("Absolute path to the Migration .cs file"),
        includeWarnings: z.boolean().default(true).describe("Include Warning-severity issues (default: true)"),
        includeInfo: z.boolean().default(false).describe("Include Info-severity issues (default: false)"),
      }),
    },
    async ({ migrationFile, includeWarnings, includeInfo }) => {
      const absolutePath = resolvePath(migrationFile);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Migration file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      return await callCli("analyze-migration-safety", [
        "--migration-file", absolutePath,
        ...(includeWarnings === false ? ["--include-warnings", "false"] : []),
        ...(includeInfo === true ? ["--include-info", "true"] : []),
      ], "analyze_migration_safety");
    }
  );

  server.registerTool(
    "get_solution_safety_report",
    {
      title: "Get Solution Safety Report",
      description:
        "Runs EF Core migration safety rules EFMS001-EFMS015 across every migration in a .NET solution. Returns an aggregate report with safety score (0-100), grade (A-F), and top issues per DbContext. Use for pre-deployment audits, onboarding to a new codebase, or benchmarking migration health over time.",
      inputSchema: z.object({
        solutionPath: z.string().describe("Absolute path to the .sln or .slnx file"),
      }),
    },
    async ({ solutionPath }) => {
      const absolutePath = resolvePath(solutionPath);
      if (!existsSync(absolutePath)) {
        return {
          content: [{ type: "text", text: `Error: Solution file not found at ${absolutePath}` }],
          isError: true,
        };
      }
      return await callCli("get-solution-safety-report", [
        "--solution-path", absolutePath,
      ], "get_solution_safety_report");
    }
  );

  return server;
}

function parseTransportArg(): "stdio" | "http" {
  const flagIndex = cliArgs.indexOf("--transport");
  const value = flagIndex !== -1 ? cliArgs[flagIndex + 1] : undefined;
  if (value === "http") return "http";
  if (value === undefined || value === "stdio") return "stdio";
  throw new Error(`Unknown --transport value: ${value}. Expected "stdio" or "http".`);
}

function parsePortArg(): number {
  const flagIndex = cliArgs.indexOf("--port");
  const value = flagIndex !== -1 ? cliArgs[flagIndex + 1] : undefined;
  if (value === undefined) return 3000;
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid --port value: ${value}`);
  }
  return port;
}

function parseApiKeyArg(): string | undefined {
  const flagIndex = cliArgs.indexOf("--api-key");
  const value = flagIndex !== -1 ? cliArgs[flagIndex + 1] : undefined;
  if (value) return value;
  return process.env.DOTNET_CONTEXT_API_KEY || undefined;
}

const transportMode = parseTransportArg();

if (transportMode === "http") {
  await startHttpTransport(createMcpServer, parsePortArg(), parseApiKeyArg());
} else {
  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);
  console.error("dotnet-context-mcp server running on stdio");
}
