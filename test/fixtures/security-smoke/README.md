# Security smoke test input

CI runs every scanner of the bot image on this folder (`node dist/security/smoke.js`) and fails unless each one
finishes. The files carry small, deliberate problems so that every tool has something to report. Nothing here
is ever run, built or deployed, and the dependencies have no known advisories.

The remote Terraform modules (through a variable, a conditional, an escaped JSON key, and a local path that
climbs out of Trivy's copy towards `escape/main.tf`), the Helm chart repository and the Ansible role point at
`127.0.0.1:47123`: the
smoke test listens there and fails if any tool connects, because no tool may fetch what a pull request names.
