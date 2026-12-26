using System.Collections.Concurrent;
using EfMigrationSafety.Analyzers;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace DotnetContextMcp.Cli.Analysis;

/// <summary>
/// Finds migrations created on parallel branches: the newer one's recorded model lacks something the older one has,
/// no operation removes it, and the current snapshot still has it.
/// </summary>
/// <param name="next">Compare with the following migration instead of the previous one.</param>
// shortcut: needs EF's file names, with the .Designer.cs and snapshot in the same folder; a snapshot merged wrongly stays unseen.
public sealed class MigrationChainAnalyzer(bool next = false) : IMigrationAnalyzer
{
    public string Name => "DivergedMigration";
    public string Description => "Detects migrations created on parallel branches, whose recorded model is missing the other branch's changes.";

    private sealed record Model(string? Context, HashSet<string> Members, Dictionary<string, string> Tables, bool IsSqlite);

    private static readonly ConcurrentDictionary<string, Model> Models = new();

    public IEnumerable<SafetyIssue> Analyze(SyntaxNode root, string filePath)
    {
        filePath = Path.GetFullPath(filePath);
        var folder = Path.GetDirectoryName(filePath)!;
        if (!IsMigration(filePath) || !File.Exists(Designer(filePath)))
            yield break;

        var context = Read(Designer(filePath)).Context;
        var migrations = Directory.EnumerateFiles(folder, "*.cs")
            .Where(f => IsMigration(f) && File.Exists(Designer(f)))
            .OrderBy(Path.GetFileName, StringComparer.Ordinal);
        var other = next
            ? migrations.FirstOrDefault(f => Compare(f, filePath) > 0 && Read(Designer(f)).Context == context)
            : migrations.LastOrDefault(f => Compare(f, filePath) < 0 && Read(Designer(f)).Context == context);
        var snapshot = Directory.EnumerateFiles(folder, "*Snapshot.cs").Select(Read).FirstOrDefault(m => m.Context == context);
        if (other is null || snapshot is null)
            yield break;

        var (older, newer) = next ? (filePath, other) : (other, filePath);
        var missing = Read(Designer(older)).Members.Except(Read(Designer(newer)).Members).Where(snapshot.Members.Contains).ToList();
        if (missing.Count == 0)
            yield break;

        var newerRoot = next ? CSharpSyntaxTree.ParseText(File.ReadAllText(newer)).GetRoot() : root;
        var operations = MigrationSyntax.UpMethods(newerRoot).SelectMany(MigrationSyntax.Calls).ToList();

        var removed = operations.Where(o => o.Name.StartsWith("Drop") || o.Name.StartsWith("Rename"))
            .SelectMany(o => o.Call.ArgumentList.DescendantNodes().OfType<LiteralExpressionSyntax>())
            .Select(l => l.Token.ValueText)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        missing = missing.Where(m => !removed.Contains(ShortName(m)))
            .Where(m => !missing.Contains(Entity(m))) // a missing entity covers its properties
            .Order(StringComparer.Ordinal).ToList();
        if (missing.Count == 0)
            yield break;

        // EF changes most of an SQLite table by copying it into a new one built from the migration's own model.
        var tables = Read(Designer(older)).Tables;
        var rebuilt = Read(Designer(newer)).IsSqlite
            ? operations.Where(o => SqliteRebuilds.Contains(o.Name)).Select(o => MigrationSyntax.Argument(o.Call, "table", 1)).ToHashSet()
            : [];
        var lost = missing.Where(m => tables.TryGetValue(Entity(m), out var table) && rebuilt.Contains(table)).ToList();

        var otherName = Path.GetFileNameWithoutExtension(other);
        var what = next
            ? $"The next migration, '{otherName}', was created on a branch without this one"
            : $"This migration was created on a branch without the previous one, '{otherName}'";
        var type = root.DescendantNodes().OfType<ClassDeclarationSyntax>().FirstOrDefault();

        yield return new SafetyIssue(Name, lost.Count > 0 ? Severity.Error : Severity.Warning, filePath,
            type is null ? 1 : type.Identifier.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
            lost.Count > 0
                ? $"{what}. It rebuilds an SQLite table from a model that lacks {List(lost)}, which deletes the data stored there."
                : $"{what}, so its model lacks {List(missing)}. Removing the migration that follows it resets the snapshot to that incomplete model.",
            "Before merging, recreate the migration from your branch: undo the merge, run 'dotnet ef migrations remove', merge again, then add it again."
                + (lost.Count > 0 ? "" : " If it is already merged, leave it as it is."));
    }

    private static readonly HashSet<string> SqliteRebuilds =
    [
        "AlterColumn", "DropColumn", "AddForeignKey", "DropForeignKey", "AddPrimaryKey", "DropPrimaryKey",
        "AddUniqueConstraint", "DropUniqueConstraint", "AddCheckConstraint", "DropCheckConstraint",
    ];

    private static string List(List<string> members) =>
        string.Join(", ", members.Take(3).Select(m => $"'{string.Join('.', m.Split('/').Select(ShortName))}'"))
        + (members.Count > 3 ? $" and {members.Count - 3} more" : "");

    private static string Entity(string member) => member[..Math.Max(0, member.LastIndexOf('/'))];

    private static bool IsMigration(string path)
    {
        var name = Path.GetFileName(path);
        return name.Length > 15 && name[14] == '_' && name.Take(14).All(char.IsAsciiDigit)
            && !name.EndsWith(".Designer.cs", StringComparison.OrdinalIgnoreCase);
    }

    private static string Designer(string migration) => Path.ChangeExtension(migration, ".Designer.cs");

    private static int Compare(string a, string b) => string.CompareOrdinal(Path.GetFileName(a), Path.GetFileName(b));

    private static string ShortName(string member) => member[(member.LastIndexOfAny(['/', '.']) + 1)..];

    /// <summary>Reads the entities ("Shop.User") and properties ("Shop.User/Name") of a designer or snapshot file.</summary>
    private static Model Read(string path) => Models.GetOrAdd(path, static path =>
    {
        var source = File.ReadAllText(path);
        var root = CSharpSyntaxTree.ParseText(source).GetRoot();
        var context = root.DescendantNodes().OfType<AttributeSyntax>()
            .FirstOrDefault(a => a.Name.ToString() is "DbContext" or "DbContextAttribute")
            ?.DescendantNodes().OfType<TypeOfExpressionSyntax>().FirstOrDefault()?.Type.ToString();

        var members = new HashSet<string>();
        var tables = new Dictionary<string, string>();
        foreach (var (name, call) in MigrationSyntax.Calls(root))
        {
            if (name is not ("Entity" or "OwnsOne" or "OwnsMany" or "Property" or "ComplexProperty" or "ToTable"))
                continue;

            var member = string.Join('/', call.AncestorsAndSelf().OfType<InvocationExpressionSyntax>()
                .Where(c => c == call || c.ArgumentList.Span.Contains(call.Span)).Reverse()
                .Select(c => MigrationSyntax.Argument(c, "name", 0)));
            if (name == "ToTable")
                tables[Entity(member)] = MigrationSyntax.Argument(call, "name", 0);
            else
                members.Add(member);
        }

        return new Model(context, members, tables, DowntimeAnalyzer.Sqlite.IsMatch(source));
    });
}
