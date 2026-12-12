# Native build of freeperry with PerryTS (https://github.com/PerryTS/perry)
#   docker build -t freeperry .
#   docker run --rm -it freeperry

# ---- build: Node.js + npm to install the Perry compiler, a C toolchain as linker
FROM node:24-bookworm-slim AS build

RUN apt-get update \
    && apt-get install -y --no-install-recommends clang-19 gcc ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci && npx perry --version

COPY src ./src
RUN mkdir -p dist && PERRY_LLVM_CLANG=/usr/bin/clang-19 npm run build:native

# ---- runtime: the native executable only, no node runtime
FROM debian:bookworm-slim AS runtime

WORKDIR /work
COPY --from=build /app/dist/freeperry /usr/local/bin/freeperry
RUN ln -s freeperry /usr/local/bin/freep

ENV TERM=xterm-256color
ENTRYPOINT ["freeperry"]
