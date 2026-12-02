# stellarc control plane — the only container image for now.
# Bun runs the TS directly; no build/transpile step exists to cache.
FROM oven/bun:1.2.0
WORKDIR /app

# ponytail: no bun.lock committed yet — pin via --frozen-lockfile once the
# first CI install lands one in-repo.
COPY package.json ./
COPY apps/control/package.json apps/control/
RUN bun install --production

COPY apps/control/src apps/control/src

ENV PORT=3000
EXPOSE 3000
CMD ["bun", "apps/control/src/main.ts"]
