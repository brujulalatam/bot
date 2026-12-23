#!/usr/bin/env bash
# Starts the sandbox and its proxy as compose.yaml defines them and runs two changes in a row through them:
# the lockfile must be regenerated, and the repository's code must find itself isolated both times.
set -euo pipefail
cd "$(dirname "$0")/.."

project=lyzard-sandbox-smoke
compose() { docker compose -p "$project" -f compose.yaml "$@"; }
trap 'compose down --volumes --remove-orphans >/dev/null 2>&1 || true' EXIT

compose up -d --build sandbox sandbox-proxy

tar -czf - -C test/fixtures sandbox | docker run --rm -i --network "${project}_sandbox" "$project-sandbox" node -e '
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", async () => {
    const archive = Buffer.concat(chunks).toString("base64");
    const content = JSON.stringify({ name: "sandbox-smoke", version: "1.0.0", scripts: { typecheck: "node probe.cjs", test: "exit 3" }, dependencies: { "is-odd": "3.0.1" } });
    const body = JSON.stringify({ archive, files: [{ path: "package.json", content }] });
    const run = async () => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
          const response = await fetch("http://sandbox:8080/run", { method: "POST", body });
          if (response.ok) return (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error("the sandbox never answered");
    };
    for (const job of [1, 2]) {
      const events = await run();
      const lock = events.find((event) => event.event === "lockfiles");
      const check = (name) => events.find((event) => event.event === "check" && event.name === name);
      const good = lock?.files[0]?.path === "package-lock.json" && lock.files[0].content.includes("is-odd-3.0.1.tgz")
        && check("install")?.ok && check("typecheck")?.output.includes("ISOLATED") && check("typecheck").ok
        && check("test")?.ok === false && events.at(-1).event === "end";
      console.log(`job ${job}: ${good ? "ok" : JSON.stringify(events, null, 2)}`);
      if (!good) process.exit(1);
    }
  });
'
