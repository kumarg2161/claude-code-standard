# Image for unattended runs. The plugin folders are mounted read-only at run time, so this holds only tools.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim
ARG CLAUDE_VERSION=2.1.358
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git jq python3 ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
 && (command -v corepack >/dev/null || npm install -g corepack) \
 && corepack enable  # pnpm and yarn in the version each project pins
RUN mkdir -p /work /opt/ccs/plugins && chmod 1777 /work
ENV CCS_CONTAINER=1
USER node
