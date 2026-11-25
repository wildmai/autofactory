# 0103: Optional console login

The console and API default to requiring no login, as requested for local use.
This supersedes the mandatory admin token in plan.md section 13.3 and its environment variable table, and the automatic admin token generation in decision 0016.

An unset or empty `FACTORY_ADMIN_TOKEN` disables console and API authentication.
A nonempty value enables the existing bearer token and HTTP-only session cookie checks.
The console continues to display its sign-in form on an API 401 response.
Webhook signatures and the internal per-run GitHub broker authorization keep their own checks.

CLI initialization generates the encryption key and database password, but leaves the admin token unset.
Existing configured tokens and explicit empty values are preserved across restarts.
When login is disabled, startup opens the console URL without a token fragment and prints no sign-in link.
`factory token` explains how to enable login when no token is configured.

Regression coverage includes browser access without a session, login with an explicitly configured token, API reads and writes, environment defaults, and CLI initialization and startup.
