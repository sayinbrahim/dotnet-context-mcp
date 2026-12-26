// Minimal EF Core stand-ins, so the tests need no NuGet packages.
namespace Microsoft.EntityFrameworkCore
{
    public class DbContext { }
    public class DbSet<T> { }
}

namespace Shop.Data
{
    using Microsoft.EntityFrameworkCore;

    public class User { public int Id { get; set; } }
    public class ShopContext : DbContext { public DbSet<User> Users { get; set; } }
}
