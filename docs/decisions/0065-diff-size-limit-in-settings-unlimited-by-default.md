# 0065 — The diff size limit is set in Settings, and has none by default

Status: accepted. Changes section 16 (`checks.max_diff_lines`, default 800). Builds on 0063 and 0064 (cost is the only
limit on the loops; every limit can be switched off).

## Problem

`checks.max_diff_lines` failed the `diff_size` check of any task whose change was larger than 800 added plus removed
lines. It could only be changed by editing the settings document, and it had no "off" value: the integration branch
ran with `Number.MAX_SAFE_INTEGER` to mean no limit. A large but correct change reworked until the budget ran out.

## Decision

- `checks.max_diff_lines` is a whole number of lines, at least 1, or `-1` for no limit. The default is `-1`. Any
  other value (0, -2) is rejected when the settings are saved.
- With `-1` the `diff_size` check still runs and reports the size (`N changed lines (no limit) in M file(s)`), and
  always passes. The integration checks pass `-1` instead of `Number.MAX_SAFE_INTEGER`.
- Console: **Settings → Policies and budgets → Change size** has "Max changed lines per task" with an Unlimited
  switch, like the cost limits. Unlimited saves `-1`; switching it off offers 800.
- Projects whose settings already name a number keep it.
