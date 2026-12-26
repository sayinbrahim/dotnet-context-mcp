using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace DotnetContextMcp.Cli.Analysis;

/// <summary>Reads migrationBuilder calls, and the SQL passed to them, out of a migration's Up() method.</summary>
// shortcut: regex matching misses dynamic SQL and SQL held in constants or files; move to a real SQL parser if that matters.
internal static class MigrationSyntax
{
    private const RegexOptions Options = RegexOptions.IgnoreCase | RegexOptions.Multiline | RegexOptions.CultureInvariant;

    private static readonly Regex LiteralsAndComments =
        new(@"'(?:[^']|'')*'|--[^\n]*|/\*.*?\*/", RegexOptions.Singleline);

    private static readonly Regex Routine =
        new(@"\b(?:CREATE|ALTER)\s+(?:OR\s+(?:ALTER|REPLACE)\s+)?(?:PROC|PROCEDURE|FUNCTION|TRIGGER)\b", Options);

    private static readonly Regex Batch = new(@"^\s*GO\s*$", Options);

    private static readonly Regex Statement =
        new(@";|(?=^\s*(?:DELETE|TRUNCATE|DROP|UPDATE|INSERT|ALTER|CREATE|SELECT)\b)", Options);

    private static readonly Regex TempTable =
        new(@"\bCREATE\s+TEMP(?:ORARY)?\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[""`]?(?<name>\w+)", Options);

    public static IEnumerable<MethodDeclarationSyntax> UpMethods(SyntaxNode root) =>
        root.DescendantNodes().OfType<MethodDeclarationSyntax>().Where(m => m.Identifier.Text == "Up");

    /// <summary>Method calls on an object, such as migrationBuilder.DropTable(...), with the method's name.</summary>
    public static IEnumerable<(string Name, InvocationExpressionSyntax Call)> Calls(SyntaxNode node) =>
        node.DescendantNodes().OfType<InvocationExpressionSyntax>()
            .Where(call => call.Expression is MemberAccessExpressionSyntax)
            .Select(call => (((MemberAccessExpressionSyntax)call.Expression).Name.Identifier.Text, call));

    public static int Line(SyntaxNode node) => node.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

    /// <summary>
    /// The statements a Sql() call runs, without comments, string contents or routine definitions.
    /// Temporary tables are named #name, as on SQL Server.
    /// </summary>
    public static IEnumerable<string> Statements(string sql)
    {
        sql = LiteralsAndComments.Replace(sql, m => m.Value[0] == '\'' ? "''" : " ");
        foreach (var name in TempTable.Matches(sql).Select(m => m.Groups["name"].Value).Distinct().ToList())
            sql = Regex.Replace(sql, $@"[""`]?\b{name}\b[""`]?", "#" + name, Options);

        return Batch.Split(sql)
            .Where(batch => !Routine.IsMatch(batch)) // defining a routine does not run its body
            .SelectMany(batch => Statement.Split(batch));
    }

    public static string Argument(InvocationExpressionSyntax call, string name, int position)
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
