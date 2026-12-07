# Test image for Eazen Agent. BASE = official distribution image (see run-linux-tests.ps1).
ARG BASE=kalilinux/kali-rolling
FROM ${BASE}
ARG NODE_VERSION=24.23.0
RUN set -eux; \
    if command -v apt-get >/dev/null; then \
      apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl xz-utils python3 git zsh procps; \
      rm -rf /var/lib/apt/lists/*; \
    elif command -v dnf >/dev/null; then \
      dnf install -y curl xz python3 git zsh procps-ng findutils tar shadow-utils; dnf clean all; \
    elif command -v pacman >/dev/null; then \
      pacman -Syu --noconfirm --needed curl xz python git zsh procps-ng; pacman -Scc --noconfirm; \
    fi
# Official Node.js binary, verified against the published SHA-256 checksums.
RUN set -eux; arch="$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')"; cd /tmp; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"; \
    grep " node-v${NODE_VERSION}-linux-${arch}.tar.xz\$" SHASUMS256.txt | sha256sum -c -; \
    tar -xJf "node-v${NODE_VERSION}-linux-${arch}.tar.xz" -C /usr/local --strip-components=1; \
    rm -f node-v* SHASUMS256.txt; node --version
RUN useradd -m -s /bin/bash tester
USER tester
WORKDIR /home/tester
# Pre-create the npm cache dir so an optional shared cache volume is owned by "tester".
RUN mkdir -p /home/tester/.npm
