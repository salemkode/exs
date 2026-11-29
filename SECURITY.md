# Security policy

## Trust model

An exs token grants remote code execution on every worker connected to that
coordinator. A build can run project dependency install scripts, config
plugins and native build scripts with the worker account's privileges.
Trust every caller who holds the token and every project they submit. Run
workers under an account with access appropriate for the builds they run.

The coordinator binds to localhost by default. The API uses plain HTTP.
Keep it on localhost or bind it to a Tailscale address or another trusted
private network with access controls. Keep it off the public internet.
Protect the token and keep `config.json` at mode `600`. If the token is
exposed, replace it and update the coordinator, clients and workers.

## Reporting a vulnerability

Use **Report a vulnerability** under the repository's **Security** tab to
open a GitHub private vulnerability report. Include the affected version,
the impact and steps to reproduce the issue. Redact credentials and other
sensitive details from any logs. [Report privately](https://github.com/salemkode/exs/security/advisories/new)
