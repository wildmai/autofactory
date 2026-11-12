# 0070 — HTTPS with Caddy, for a domain or a bare IP

Status: accepted. Fills in section 13.3 ("TLS in front of it") and section 16's install.

## Problem

Section 13.3 lets the factory be exposed only with `FACTORY_PUBLIC_URL` and TLS in front of it, but left the TLS to
the operator. Webhooks need it (GitHub delivers only to a reachable HTTPS URL), and the console's admin token must
not cross the network in clear text. Operators who install with the one-shot script got no help: they had to pick a
proxy, get a certificate, and keep it renewed. Many test and small servers have no domain at all, only an IP.

## Decision

- **Caddy runs beside the factory.** `factory gateway <address>` records the address in `factory.env`
  (`FACTORY_GATEWAY_ADDRESS`, optional `FACTORY_GATEWAY_EMAIL`, `FACTORY_GATEWAY_TLS=internal`, and
  `FACTORY_PUBLIC_URL=https://<address>`). `factory start` then writes `<home>/gateway/Caddyfile` and runs
  `caddy run` as its child: certificates in `<home>/gateway/data` (`XDG_DATA_HOME`), its log in
  `<home>/logs/caddy.log`, the admin API off, started again (2 s, doubling to a minute) when it exits, and stopped
  with the factory. The factory itself keeps listening on `127.0.0.1`; Caddy proxies to it. The service
  (`factory service install`) gets it the same way.
- **The certificate follows the address**, fetched and renewed by Caddy:
  - a domain: Caddy's automatic HTTPS (Let's Encrypt);
  - a public IP: Let's Encrypt issues IP certificates only under its `shortlived` ACME profile (about 6 days), which
    the Caddyfile asks for (`tls { issuer acme { profile shortlived } }`; Caddy 2.10 or newer, checked by
    `factory doctor`). Without it Caddy would use its own CA for an IP;
  - a private IP, or `--internal`: Caddy's own CA (`tls internal`), trusted where its root is installed. A public CA
    cannot validate a private address.
- **Nothing in the server changes.** Webhook signatures are checked on the raw body, which Caddy passes as is; the
  live stream is `text/event-stream`, which Caddy flushes as it comes; the session cookie is `Secure` once
  `FACTORY_PUBLIC_URL` is https.
- **A gateway on another machine**: `factory gateway <address> --upstream host:port` prints the Caddyfile for it and
  sets only `FACTORY_PUBLIC_URL`.
- **`scripts/install.sh --https <domain|IP|auto>`** (also asked interactively) does it in one go: `auto` finds the
  public IP (a public interface address, else what an IP echo service sees, for a cloud VM behind NAT); Caddy is
  installed when missing or too old (official apt or dnf repository, brew, pacman, winget, else Caddy's own download
  into `~/.autofactory/bin`, named by `FACTORY_CADDY_BIN`); on Linux the distribution's Caddy service is disabled (it
  would hold port 80), the binary may open ports 80 and 443 (`setcap`), and ufw, when active, opens them; then
  `factory gateway` runs.
- A missing Caddy, or one that cannot open its ports, is a warning with the fix; the factory still serves locally.

## Consequences

- Ports 80 and 443 belong to the factory's Caddy on that machine; another web server there must move, or use
  `--upstream` with its own proxy.
- Let's Encrypt validates through ports 80 or 443 from the internet: a cloud firewall or security group must allow
  them. An IP certificate is renewed every few days, so Caddy must keep running (it does, with the factory).
- `auto` sends one request to a public IP echo service when the machine has no public address of its own.
