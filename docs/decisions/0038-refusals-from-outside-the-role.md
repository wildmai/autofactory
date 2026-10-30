# 0038 — A refusal the role already allows is shown as coming from outside the factory

Status: accepted. Extends 0037. Found on wildcode (Windows, 0.2.6): an operator allowed Glob and WebFetch from the
console and on the role page, and runs kept being refused both (`Permission to use Glob has been denied`).

## Problem

0037's Allow adds a rule to the role. When the role already allows the rule, Allow published nothing, said "may
now use", and hid the request, and the next run was refused again. The role is not the only source of refusals:
Claude Code also applies its own settings files (the operator's `~/.claude/settings.json`, the managed settings an
administrator installs, and the repository's `.claude/settings.json` and `settings.local.json`), whose deny rules
win over any allow, and whose ask rules refuse in a `-p` run, which cannot ask. Claude Code also refuses some
calls by itself in an unattended run (for example paths it cannot place inside the run's folders).

The same calls, with the same flags and the factory's settings file, were not refused on Linux with Claude Code
2.1.312: in plan and acceptEdits mode, in sub-agents run in the background, and with `~` paths. The Windows cause
is not known yet.

## Decision

1. A request whose rule the role already allows (`allowedByRole`) offers no Allow. It says the refusal came from
   outside the factory's rules, and offers Dismiss.
2. Every request lists the deny and ask rules of those Claude Code settings files on the factory's computer that
   match the call (`elsewhere`: a rule covering it or covered by it; for Glob and Grep, Read rules too), with the
   file, so the operator can change them there.
