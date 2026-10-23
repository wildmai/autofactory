# factory-runner (section 14): the pinned CLIs and common toolchains for `workspace: container` roles.
# The orchestrator runs it with a read-only root filesystem, /tmp as tmpfs, no capabilities, and the worktree,
# run directory and git directory mounted at their host paths. Build with the versions pinned in Settings:
#   docker build --build-arg CLAUDE_CODE_VERSION=2.1.309 --build-arg CODEX_VERSION=0.50.0 \
#     -t factory-runner:2.1.309 docker/factory-runner
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
RUN test -n "$CLAUDE_CODE_VERSION" && test -n "$CODEX_VERSION" \
 && apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 python3-pip ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force

# The orchestrator passes --user <host uid>:<gid> so files in the worktree keep their owner; HOME is on the tmpfs.
ENV HOME=/tmp/home \
    npm_config_cache=/tmp/npm-cache \
    PIP_CACHE_DIR=/tmp/pip-cache \
    DISABLE_AUTOUPDATER=1
