FROM oven/bun:1.4.5-alpine AS base
WORKDIR /app
COPY package.json bun.lock ./

FROM base AS dev
ENV NODE_ENV=development
ENV HOST=0.0.0.0
ENV PORT=3000
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
EXPOSE 3000
CMD ["bun", "run", "dev"]

FROM base AS production-dependencies
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-alpine AS production
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
COPY package.json ./
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY src ./src
USER bun
EXPOSE 3000
CMD ["bun", "--no-env-file", "src/server.ts"]
