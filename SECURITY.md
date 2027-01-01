# Security policy

## Report a problem

Please report a security problem privately, by email to **support@apexaiofficial.com**, not in a public issue.

Say:

- what you found and what it allows,
- the steps to reproduce it,
- the plugin's version (`plugins/codex/.claude-plugin/plugin.json`), your Codex CLI version and your operating system.

Never send an API key, a token, `~/.codex/auth.json` or private code. A small made-up repository that shows the problem is best.

We answer within a few working days and keep you informed until it is settled.

## Supported versions

Fixes go into the newest release. Older releases get none: see "Upgrade or roll back" in the [README](./README.md#upgrade-or-roll-back).

## Scope

This policy covers this fork's own code: the plugin in `plugins/codex/`, its scripts and its hooks. Examples are a brief or a repository that makes the plugin run a command it must not run, a read-only review that changes files, integration that writes outside its target, and data that leaves the repository under review when it must not.

The Codex CLI, its sandbox and its models belong to OpenAI: see [OpenAI's security policy](https://github.com/openai/codex/security/policy). Problems in Claude Code itself go to Anthropic. If you can't tell where a problem belongs, write to us.
