using System.Text.RegularExpressions;
using EfMigrationSafety.Analyzers;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace DotnetContextMcp.Cli.Analysis;

// Lives here rather than in EfMigrationSafety.Analyzers until that package's next release.
// Replaces that package's RenameOperationAnalyzer, which reports every rename as Info and ignores raw SQL.
public sealed class DowntimeAnalyzer : IMigrationAnalyzer
{
    public string Name => "Downtime";
    public string Description => "Detects index builds and constraint checks that block a live table, and renames that break running code.";

    private const RegexOptions Options = RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.CultureInvariant;
    private const string Table = @"(?:[\w\[\]""`?]+\.)*[\[""`]?(?<table>[#\w?]+)";

    private static readonly Regex CreateTable = new(@"\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?" + Table, Options);

    private static readonly Regex CreateIndex =
        new(@"\bCREATE\s+(?:UNIQUE\s+)?(?:(?:NON)?CLUSTERED\s+)?INDEX\s(?!\s*CONCURRENTLY\b).*?\bON\s+(?:ONLY\s+)?" + Table, Options);

    private static readonly Regex OnlineIndex = new(@"\bONLINE\s*=\s*ON\b", Options);

    private static readonly Regex AddConstraint =
        new(@"\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?" + Table + @".*?\bADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:FOREIGN\s+KEY|CHECK|UNIQUE|PRIMARY\s+KEY)\b", Options);

    private static readonly Regex UncheckedConstraint = new(@"\bWITH\s+NOCHECK\b|\bNOT\s+VALID\b|\bUSING\s+INDEX\b", Options);

    private static readonly Regex Rename =
        new(@"\bALTER\s+TABLE\b.*?\bRENAME\b(?!\s+(?:INDEX|KEY|CONSTRAINT)\b)|\bsp_rename\b", Options);

    internal static readonly Regex Sqlite = new(@"""INTEGER""|Sqlite:");

    private static readonly Regex RenamesIndex = new(@"\bsp_rename\b.*'INDEX'", Options);

    public IEnumerable<SafetyIssue> Analyze(SyntaxNode root, string filePath)
    {
        var issues = MigrationSyntax.UpMethods(root).SelectMany(up => AnalyzeUp(up, filePath));

        // Only the generated designer file reliably shows which database a migration is for.
        var designer = Path.ChangeExtension(filePath, ".Designer.cs");
        var source = root.ToFullString() + (File.Exists(designer) ? File.ReadAllText(designer) : "");

        // SQLite locks the whole database for any write and has no online alternative.
        if (Sqlite.IsMatch(source))
            return issues.Where(i => i.AnalyzerName is not ("BlockingIndex" or "BlockingConstraint"));

        // MySQL keeps accepting writes while it builds an index.
        return source.Contains("MySql", StringComparison.OrdinalIgnoreCase) ? issues.Where(i => i.AnalyzerName != "BlockingIndex") : issues;
    }

    private static IEnumerable<SafetyIssue> AnalyzeUp(MethodDeclarationSyntax up, string filePath)
    {
        var calls = MigrationSyntax.Calls(up).ToList();

        // A table this migration creates is empty, so locking or scanning it costs nothing.
        var newTables = calls.Where(c => c.Name == "CreateTable").Select(c => MigrationSyntax.Argument(c.Call, "name", 0))
            .Concat(calls.Where(c => c.Name == "Sql")
                .SelectMany(c => MigrationSyntax.Statements(MigrationSyntax.Argument(c.Call, "sql", 0)))
                .Select(s => CreateTable.Match(s)).Where(m => m.Success).Select(m => m.Groups["table"].Value))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        bool IsLive(string table) => !newTables.Contains(table) && !table.StartsWith('#');

        foreach (var (name, call) in calls)
        {
            var line = MigrationSyntax.Line(call);
            var table = MigrationSyntax.Argument(call, "table", 1);

            switch (name)
            {
                case "CreateIndex" when IsLive(table) && !IsBuiltOnline(call):
                    yield return BlockingIndex(table, filePath, line);
                    break;

                case "AddForeignKey" or "AddCheckConstraint" or "AddUniqueConstraint" or "AddPrimaryKey" when IsLive(table):
                    yield return BlockingConstraint(table, filePath, line);
                    break;

                case "RenameColumn" or "RenameTable":
                    yield return BreakingRename($"{name} changes '{MigrationSyntax.Argument(call, "name", 0)}'", Severity.Warning, filePath, line);
                    break;

                case "RenameIndex" or "RenameSequence":
                    yield return BreakingRename($"{name} changes '{MigrationSyntax.Argument(call, "name", 0)}'", Severity.Info, filePath, line);
                    break;

                case "Sql":
                    var sql = MigrationSyntax.Argument(call, "sql", 0);
                    var statements = MigrationSyntax.Statements(sql).ToList();

                    var index = statements.Where(s => !OnlineIndex.IsMatch(s)).Select(s => CreateIndex.Match(s))
                        .FirstOrDefault(m => m.Success && IsLive(m.Groups["table"].Value));
                    if (index is not null)
                        yield return BlockingIndex(index.Groups["table"].Value, filePath, line);

                    var constraint = statements.Where(s => !UncheckedConstraint.IsMatch(s)).Select(s => AddConstraint.Match(s))
                        .FirstOrDefault(m => m.Success && IsLive(m.Groups["table"].Value));
                    if (constraint is not null)
                        yield return BlockingConstraint(constraint.Groups["table"].Value, filePath, line);

                    if (statements.Any(s => Rename.IsMatch(s)) && !RenamesIndex.IsMatch(sql))
                        yield return BreakingRename("Raw SQL renames a table or column", Severity.Warning, filePath, line);
                    break;
            }
        }
    }

    // CreateIndex(...).Annotation("SqlServer:Online", true) or .Annotation("Npgsql:CreatedConcurrently", true)
    private static bool IsBuiltOnline(InvocationExpressionSyntax createIndex) =>
        createIndex.Ancestors().TakeWhile(a => a is not StatementSyntax).OfType<InvocationExpressionSyntax>()
            .Any(a => MigrationSyntax.Argument(a, "name", 0) is "SqlServer:Online" or "Npgsql:CreatedConcurrently");

    private static SafetyIssue BlockingIndex(string table, string filePath, int line) =>
        new("BlockingIndex", Severity.Warning, filePath, line,
            $"Building this index blocks writes to the existing table '{table}' until it finishes.",
            "On a large table, build it online: IsCreatedOnline() on SQL Server Enterprise or Azure SQL, IsCreatedConcurrently() on PostgreSQL.");

    private static SafetyIssue BlockingConstraint(string table, string filePath, int line) =>
        new("BlockingConstraint", Severity.Warning, filePath, line,
            $"Adding this constraint checks every row of the existing table '{table}' while holding a lock.",
            "On a large table, add it unchecked (WITH NOCHECK on SQL Server, NOT VALID on PostgreSQL) and validate it in a separate step.");

    private static SafetyIssue BreakingRename(string what, Severity severity, string filePath, int line) =>
        new("RenameOperation", severity, filePath, line,
            $"{what}. Code still using the old name fails, including the previous version while it is being replaced.",
            "For a deployment without downtime, add the new name, copy the data, switch the code, and remove the old name in a later release.");
}
