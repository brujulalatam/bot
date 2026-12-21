using System.Data.SqlClient;
using System.Diagnostics;
using System.IO;
using System.Runtime.Serialization.Formatters.Binary;
using Newtonsoft.Json;

public class Accounts
{
    public void Find(SqlConnection conn, string id)
    {
        // ruleid: lyzard.csharp.command-or-sql-injection
        var query = new SqlCommand("SELECT * FROM accounts WHERE id = " + id, conn);
        // ok: lyzard.csharp.command-or-sql-injection
        var safe = new SqlCommand("SELECT * FROM accounts WHERE id = @id", conn);
    }

    public void List(string folder)
    {
        // ruleid: lyzard.csharp.command-or-sql-injection
        Process.Start("cmd.exe", "/c dir " + folder);
        // ok: lyzard.csharp.command-or-sql-injection
        Process.Start("cmd.exe", "/c dir");
    }

    public void Purge(AppDbContext db, string id)
    {
        // ruleid: lyzard.csharp.command-or-sql-injection
        db.Database.ExecuteSqlRaw("DELETE FROM accounts WHERE id = " + id);
    }

    public object Load(Stream stream)
    {
        // ruleid: lyzard.csharp.unsafe-deserialization
        var formatter = new BinaryFormatter();
        // ruleid: lyzard.csharp.unsafe-deserialization
        var settings = new JsonSerializerSettings { TypeNameHandling = TypeNameHandling.All };
        // ok: lyzard.csharp.unsafe-deserialization
        var plain = new JsonSerializerSettings { Formatting = Formatting.Indented };
        return formatter.Deserialize(stream);
    }
}
