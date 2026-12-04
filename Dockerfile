FROM ghcr.io/xtls/xray-core@sha256:9812e382e229e9ed63fd179bf1a4e3fe244c12ff3ae4fd8128745d79c87575ab AS xray
FROM oven/bun:1.4.5
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl iproute2 openssl unzip && rm -rf /var/lib/apt/lists/*
COPY --from=xray /usr/local/bin/xray /usr/local/bin/xray
WORKDIR /app
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
ENTRYPOINT ["bun", "src/cli.ts"]
