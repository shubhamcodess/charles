# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue.

Use GitHub's private vulnerability reporting on this repository: **Security → Report a vulnerability**.
Include what you found, how to reproduce it and the version or commit you tested. We aim to reply within a week
and to agree on a fix and a disclosure date with you. We'll credit you in the release notes unless you ask us not to.

## Supported versions

| Version | Supported |
|---|---|
| `main` and the latest release (0.1.x) | Yes |
| Anything older | No |

## How Charles is meant to run

Charles keeps everything on your machine or inside your network. It makes no network calls except to the sources
you configure and the local model runtimes, and sends no telemetry.

| Area | Default | For anything shared |
|---|---|---|
| Server | `KG_MODE=local`: listens on this machine only, and requests from it act as the operator | `KG_MODE=central` behind TLS, with `KG_ADMIN_TOKEN` set (at least 24 characters) |
| Agents | One API key per project; in central mode each key carries the principals it may see, and content restricted at the source is shown only to keys that match | Give each key only the principals it needs |
| Source credentials | Encrypted at rest with AES-256-GCM under the master key in the data folder; never in logs, tool output, errors or snapshots | Back up and protect the data folder and its master key |
| Neo4j | Its own instance on `127.0.0.1:7688` with the password from `.env` | Keep it on loopback or a private network |
| Ingested content | Treated as data, never as instructions; everything returned to an agent is wrapped and labelled as source content | |

Readers and connectors take untrusted input. Reports of content that escapes its label, reaches another
project's or principal's data, leaks a credential, or makes a sync hang or exhaust memory are in scope.

## Out of scope

- Running a server in local mode on a public network.
- Findings that need an attacker who already has the master key, the operator token or shell access.
- Advisories in dependencies with no path to exploit in Charles (please still tell us; we update them).
