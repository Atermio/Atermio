# Multi-shell live integration matrix container for AITerminal.
# Covers GNU bash, zsh, dash, mksh, ksh93, BusyBox ash, fish, and Python PTY framing
# plus optional tc netem high-latency / packet-loss simulation and read-only /tmp runs.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8
ARG APT_MIRROR=""

RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
    fi && \
    apt-get update && apt-get install -y --no-install-recommends \
    bash \
    zsh \
    dash \
    mksh \
    ksh \
    busybox \
    fish \
    tcsh \
    tmux \
    screen \
    nodejs \
    python3 \
    iproute2 \
    util-linux \
    bsdutils \
    coreutils \
    locales \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Create an unprivileged test user to match real SSH / container sessions
RUN useradd -m -s /bin/bash aitest

WORKDIR /workspace

# Copy only the minimal files needed when building standalone; docker run can also bind-mount the repo
COPY src-tauri/src/pty_shell/bootstrap.rs /workspace/src-tauri/src/pty_shell/bootstrap.rs
COPY src-tauri/src/pty_shell/command_builder.rs /workspace/src-tauri/src/pty_shell/command_builder.rs
COPY tests/shell-matrix/verify-shells.mjs /workspace/tests/shell-matrix/verify-shells.mjs

USER aitest

CMD ["node", "/workspace/tests/shell-matrix/verify-shells.mjs", "--strict-shells"]
