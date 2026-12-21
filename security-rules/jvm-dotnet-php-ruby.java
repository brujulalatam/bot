import java.io.ObjectInputStream;
import java.sql.Statement;

class Example {
  void run(Statement stmt, String name, ObjectInputStream in) throws Exception {
    // ruleid: lyzard.java.command-injection
    Runtime.getRuntime().exec("ls " + name);
    // ok: lyzard.java.command-injection
    Runtime.getRuntime().exec("ls");
    // ruleid: lyzard.java.sql-built-from-strings
    stmt.executeQuery("SELECT * FROM users WHERE name = '" + name + "'");
    // ok: lyzard.java.sql-built-from-strings
    stmt.executeQuery("SELECT * FROM users");
    // ruleid: lyzard.java.unsafe-deserialization
    in.readObject();
  }
}
