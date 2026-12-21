# Security smoke test input

CI runs every scanner of the bot image on this folder (`node dist/security/smoke.js`) and fails unless each one
finishes. The files carry small, deliberate problems so that every tool has something to report. Nothing here
is ever run, built or deployed, and the dependencies have no known advisories.
