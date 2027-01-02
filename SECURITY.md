# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.4.x` (latest) | Yes |
| `< 1.4.0` | No |

## Reporting a Vulnerability

Report suspected vulnerabilities **only** through [GitHub's private security advisory form](https://github.com/rein1t/agy-agent-team/security/advisories/new). **Do not disclose vulnerabilities in public Issues or Pull Requests.**

Include the affected version and platform, the impact, and enough sanitized information to reproduce the issue safely. Remove secrets, private paths, and user data from logs or attachments. Use test data and dummy credentials when reproducing an issue.

## Scope

The security-sensitive areas include access to local workspaces, Git worktree creation and cleanup, local CLI subprocess execution, deletion of archived boards, and the handling of optional external model credentials.

## What to Expect

A maintainer will typically acknowledge the report within 72 hours. We will use the private advisory to confirm impact and affected versions, coordinate a fix and its release, and agree with the reporter on when to disclose the issue. Please keep the report private while that work is in progress.
