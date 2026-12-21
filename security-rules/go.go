package main

import (
	"crypto/md5"
	"crypto/tls"
	"database/sql"
	"fmt"
	"html/template"
	"net/http"
	"os"
	"os/exec"
)

func handler(w http.ResponseWriter, r *http.Request, db *sql.DB, name string) {
	// ruleid: lyzard.go.command-through-shell
	exec.Command("sh", "-c", "ls "+name)
	// ok: lyzard.go.command-through-shell
	exec.Command("sh", "-c", "ls -la")
	// ruleid: lyzard.go.sql-built-from-strings
	db.Query(fmt.Sprintf("SELECT * FROM users WHERE name = '%s'", name))
	// ok: lyzard.go.sql-built-from-strings
	db.Query("SELECT * FROM users WHERE name = $1", name)
	// ruleid: lyzard.go.tls-verification-disabled
	_ = &tls.Config{InsecureSkipVerify: true}
	// ruleid: lyzard.go.unescaped-html-template
	_ = template.HTML(name)
	// ruleid: lyzard.go.weak-hash
	_ = md5.Sum([]byte(name))
	// ruleid: lyzard.go.path-from-request
	os.ReadFile(r.URL.Query().Get("file"))
}
