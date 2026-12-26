using System.Text.RegularExpressions;
using EfMigrationSafety.Analyzers;
using Microsoft.CodeAnalysis;

namespace DotnetContextMcp.Cli.Analysis;

// Lives here rather than in EfMigrationSafety.Analyzers until that package's next release.
public sealed class DestructiveOperationAnalyzer : IMigrationAnalyzer
{
    public string Name => "DestructiveOperation";
    public string Description => "Detects DropColumn, DropTable and data-destroying raw SQL inside Up().";

    private const RegexOptions Options = RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant;

    // Atomic groups (?>...) stop the whitespace from backtracking past the #temp-table check.
    private static readonly Regex Drop = new(
        @"\bDROP\s+(?:(?:TABLE|DATABASE|SCHEMA)(?>\s+(?:IF\s+EXISTS\s+)?)(?!\[?#)|COLUMN\b)|\bTRUNCATE\s+TABLE(?>\s+)(?!\[?#)|^\s*TRUNCATE(?>\s+)(?!TABLE\b)", Options);

    private static readonly Regex Delete =
        new(@"\bDELETE\s+FROM(?>\s+)(?!\[?#)|^\s*DELETE(?>\s+)(?!FROM\b|ON\b|WHEN\b|\[?#)", Options);

    private static readonly Regex RowFilter = new(@"\b(?:WHERE|JOIN|USING)\b", Options);

    public IEnumerable<SafetyIssue> Analyze(SyntaxNode root, string filePath)
    {
        foreach (var (name, call) in MigrationSyntax.UpMethods(root).SelectMany(MigrationSyntax.Calls))
        {
            var line = MigrationSyntax.Line(call);

            switch (name)
            {
                case "DropColumn":
                    yield return new SafetyIssue("DropColumn", Severity.Error, filePath, line,
                        $"DropColumn permanently deletes column '{MigrationSyntax.Argument(call, "name", 0)}' on table '{MigrationSyntax.Argument(call, "table", 1)}' and its data.",
                        "Stop reading and writing the column first, back up the data, then drop it in a later release.");
                    break;

                case "DropTable":
                    yield return new SafetyIssue("DropTable", Severity.Error, filePath, line,
                        $"DropTable permanently deletes table '{MigrationSyntax.Argument(call, "name", 0)}' and all of its rows.",
                        "Confirm nothing uses the table, back up the data, then drop it in a later release.");
                    break;

                case "Sql" when IsDestructive(MigrationSyntax.Argument(call, "sql", 0)):
                    yield return new SafetyIssue("DestructiveSql", Severity.Error, filePath, line,
                        "Raw SQL deletes data: DROP, TRUNCATE, or DELETE without a WHERE clause.",
                        "Back up the data first, and restrict DELETE with a WHERE clause.");
                    break;
            }
        }
    }

    private static bool IsDestructive(string sql) =>
        MigrationSyntax.Statements(sql).Any(s => Drop.IsMatch(s) || (Delete.IsMatch(s) && !RowFilter.IsMatch(s)));
}
