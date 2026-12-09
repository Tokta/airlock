# If you bump this tag, also update the node:24-slim mention in README.md.
FROM node:24-slim AS base

# git/curl/less are baseline dev tools; jq and gh are reached for by agent workflows
# (JSON pipelines and the GitHub CLI for PRs/issues/releases). ca-certificates is needed for HTTPS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl less jq gh \
 && rm -rf /var/lib/apt/lists/*

# Install pnpm via corepack (ships with Node; activating it avoids a separate npm install).
# Pinned and placed above the agent CLI layers so agent updates never bust the corepack layer.
ARG PNPM_VERSION=12.6.0
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

# Stage Google Antigravity CLI (`agy`) in its own build stage so updating Claude Code doesn't
# invalidate the ~266MB `agy` download (and updating `agy` doesn't invalidate Claude Code).
# Pass --build-arg INSTALL_AGY=0 to skip it.
FROM base AS agy
ARG INSTALL_AGY=1
ARG AGY_CACHEBUST=1
RUN mkdir -p /opt/agy \
 && if [ "$INSTALL_AGY" = "1" ]; then \
      curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /opt/agy \
      && test -x /opt/agy/agy \
      && chmod 0755 /opt/agy/agy \
      && rm -rf /root/.cache/antigravity /root/.gemini; \
    fi

FROM base

# Override at build time with --build-arg CLAUDE_CODE_VERSION=2.x.y to pin a specific
# version. Default "latest" tracks whatever's current on npm.
ARG CLAUDE_CODE_VERSION=latest

# When CLAUDE_CODE_VERSION=latest, `airlock build` passes CACHEBUST=<timestamp> to force a
# fresh refetch (the literal "latest" alone wouldn't change the layer's cache key). For pinned
# versions, the version literal itself is the cache key, so the build skips CACHEBUST and this
# layer caches normally.
ARG CACHEBUST=1
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}

# Copy root-owned `agy` binary (empty copy when INSTALL_AGY=0).
COPY --from=agy /opt/agy/ /usr/local/bin/
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true

# We DO NOT use `USER node` here. Instead, we pass `--user "$(id -u):$(id -g)"` dynamically
# at runtime (see buildRunArgs in src/docker.js). This ensures perfect file permission alignment
# between the host and the container, especially on Linux environments.
# Create a dedicated, globally writable home directory for our dynamic runtime user (sticky bit,
# like /tmp: any uid can create entries, only the owner can remove them).
RUN mkdir -p /home/airlock && chmod 1777 /home/airlock

# Override the default bash prompt to hide the "I have no name!" warning for dynamic users.
RUN echo 'PS1="airlock:\w\$ "' >> /etc/bash.bashrc

CMD ["bash"]
