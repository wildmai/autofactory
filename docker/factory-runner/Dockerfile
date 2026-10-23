# factory-runner (decision 0010): the claude and codex CLIs plus common toolchains for the Docker sandbox.
# Build it with `pnpm runner:build`, which passes the versions installed on this host. The orchestrator runs it with
# a read-only root filesystem, /tmp as tmpfs, no capabilities and the host uid/gid; the worktree, the run directory
# (holding copies of your Claude/Codex config and login) and the git directory are mounted at their host paths.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=""
ARG CODEX_VERSION=""
RUN test -n "$CLAUDE_CODE_VERSION$CODEX_VERSION" \
 && apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 python3-pip ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g \
      ${CLAUDE_CODE_VERSION:+"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"} \
      ${CODEX_VERSION:+"@openai/codex@${CODEX_VERSION}"} \
 && npm cache clean --force

ENV HOME=/tmp/home \
    npm_config_cache=/tmp/npm-cache \
    PIP_CACHE_DIR=/tmp/pip-cache \
    DISABLE_AUTOUPDATER=1
