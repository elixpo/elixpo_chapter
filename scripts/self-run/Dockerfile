# Images for running Crumb on its own repository; see run.sh.
FROM rust:1-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*
COPY . /src
WORKDIR /src
RUN cargo build --release --locked -p crumb-cli

FROM node:22-bookworm-slim AS node

FROM rust:1-bookworm AS agent
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake python3 ripgrep \
    && rm -rf /var/lib/apt/lists/*
# rust-toolchain.toml asks for "stable", which cannot be downloaded at run time.
RUN rustup toolchain install stable --profile minimal -c clippy -c rustfmt
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY --from=build /src/target/release/crumb /usr/local/bin/crumb
WORKDIR /work

FROM debian:bookworm-slim AS proxy
RUN apt-get update && apt-get install -y --no-install-recommends tinyproxy && rm -rf /var/lib/apt/lists/*
COPY scripts/self-run/tinyproxy.conf /etc/tinyproxy/tinyproxy.conf
COPY scripts/self-run/allowlist /etc/tinyproxy/allowlist
USER nobody
CMD ["tinyproxy", "-d", "-c", "/etc/tinyproxy/tinyproxy.conf"]
