# The tracker: the web app and its API at one address. See deploy/TRACKER.md.
# docker build -f deploy/tracker.Dockerfile .       (at the top of the repository)
FROM oven/bun:1.4.5 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --cwd apps/web build && bun run --cwd apps/stellarc-api build

FROM oven/bun:1.4.5-alpine
# The server reads ../migrations from where it is.
COPY --from=build /src/apps/stellarc-api/dist/main.js /app/server/main.js
COPY --from=build /src/packages/db/migrations /app/migrations
COPY --from=build /src/apps/web/dist/client /app/web
# The old Kaneo API is not in this image. It has accounts of its own, which
# anybody could open at a public address.
ENV NODE_ENV=production PORT=3000 WEB_DIR=/app/web STELLARC_KANEO=off
USER bun
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s \
	CMD wget -qO /dev/null "http://127.0.0.1:$PORT/health"
CMD ["bun", "/app/server/main.js"]
