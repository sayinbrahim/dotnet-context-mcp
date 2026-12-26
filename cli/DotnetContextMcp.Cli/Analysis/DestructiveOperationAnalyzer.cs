using System.Text.RegularExpressions;
using EfMigrationSafety.Analyzers;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace DotnetContextMcp.Cli.Analysis;

// Lives here rather than in EfMigrationSafety.Analyzers until that package's next release.
public sealed class DestructiveOperationAnalyzer : IMigrationAnalyzer
{
    public string Name => "DestructiveOperation";
    public string Description => "Detects DropColumn, DropTable and data-destroying raw SQL inside Up().";

    // shortcut: regex matching misses dynamic SQL and SQL held in constants or files; move to a real SQL parser if that matters.
    private const RegexOptions Options = RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant;

    private static readonly Regex LiteralsAndComments =
        new(@"'(?:[^']|'')*'|--[^\n]*|/\*.*?\*/", RegexOptions.Singleline);

    private static readonly Regex Routine =
        new(@"\b(?:CREATE|ALTER)\s+(?:OR\s+(?:ALTER|REPLACE)\s+)?(?:PROC|PROCEDURE|FUNCTION|TRIGGER)\b", Options);

    private static readonly Regex Batch = new(@"^\s*GO\s*$", Options);

    private static readonly Regex Statement =
        new(@";|(?=^\s*(?:DELETE|TRUNCATE|DROP|UPDATE|INSERT|ALTER|CREATE|SELECT)\b)", Options);

    // Atomic groups (?>...) stop the whitespace from backtracking past the #temp-table check.
    private static readonly Regex Drop = new(
        @"\bDROP\s+(?:(?:TABLE|DATABASE|SCHEMA)(?>\s+(?:IF\s+EXISTS\s+)?)(?!\[?#)|COLUMN\b)|\bTRUNCATE\s+TABLE(?>\s+)(?!\[?#)|^\s*TRUNCATE(?>\s+)(?!TABLE\b)", Options);

    private static readonly Regex Delete =
        new(@"\bDELETE\s+FROM(?>\s+)(?!\[?#)|^\s*DELETE(?>\s+)(?!FROM\b|ON\b|WHEN\b|\[?#)", Options);

    private static readonly Regex RowFilter = new(@"\b(?:WHERE|JOIN|USING)\b", Options);

    public IEnumerable<SafetyIssue> Analyze(SyntaxNode root, string filePath)
    {
        var calls = root.DescendantNodes()
            .OfType<MethodDeclarationSyntax>()
            .Where(m => m.Identifier.Text == "Up")
            .SelectMany(m => m.DescendantNodes().OfType<InvocationExpressionSyntax>());

        foreach (var call in calls)
        {
            if (call.Expression is not MemberAccessExpressionSyntax member)
                continue;

            var line = call.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

            switch (member.Name.Identifier.Text)
            {
                case "DropColumn":
                    yield return new SafetyIssue("DropColumn", Severity.Error, filePath, line,
                        $"DropColumn permanently deletes column '{Argument(call, "name", 0)}' on table '{Argument(call, "table", 1)}' and its data.",
                        "Stop reading and writing the column first, back up the data, then drop it in a later release.");
                    break;

                case "DropTable":
                    yield return new SafetyIssue("DropTable", Severity.Error, filePath, line,
                        $"DropTable permanently deletes table '{Argument(call, "name", 0)}' and all of its rows.",
                        "Confirm nothing uses the table, back up the data, then drop it in a later release.");
                    break;

                case "Sql" when IsDestructive(Argument(call, "sql", 0)):
                    yield return new SafetyIssue("DestructiveSql", Severity.Error, filePath, line,
                        "Raw SQL deletes data: DROP, TRUNCATE, or DELETE without a WHERE clause.",
                        "Back up the data first, and restrict DELETE with a WHERE clause.");
                    break;
            }
        }
    }

    private static bool IsDestructive(string sql) =>
        Batch.Split(LiteralsAndComments.Replace(sql, m => m.Value[0] == '\'' ? "''" : " "))
            .Where(batch => !Routine.IsMatch(batch)) // defining a routine does not run its body
            .SelectMany(batch => Statement.Split(batch))
            .Any(s => Drop.IsMatch(s) || (Delete.IsMatch(s) && !RowFilter.IsMatch(s)));

    private static string Argument(InvocationExpressionSyntax call, string name, int position)
    {
        var args = call.ArgumentList.Arguments;
        var arg = args.FirstOrDefault(a => a.NameColon?.Name.Identifier.Text == name)
            ?? (args.Count > position && args[position].NameColon is null ? args[position] : null);
        return Text(arg?.Expression);
    }

    private static string Text(ExpressionSyntax? expression) => expression switch
    {
        LiteralExpressionSyntax literal => literal.Token.ValueText,
        ParenthesizedExpressionSyntax parenthesized => Text(parenthesized.Expression),
        BinaryExpressionSyntax binary when binary.IsKind(SyntaxKind.AddExpression) => Text(binary.Left) + Text(binary.Right),
        InterpolatedStringExpressionSyntax interpolated => string.Concat(interpolated.Contents.Select(c =>
            c is InterpolatedStringTextSyntax text ? text.TextToken.ValueText : "?")),
        _ => "?",
    };
}
