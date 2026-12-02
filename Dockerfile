# Multi-stage Dockerfile para deploy opcional (VM + Coolify)
FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY packages/shared/package.json ./packages/shared/
COPY packages/database/package.json ./packages/database/
COPY packages/domain/package.json ./packages/domain/
COPY packages/ai/package.json ./packages/ai/
COPY packages/integrations/package.json ./packages/integrations/
RUN pnpm install --frozen-lockfile || pnpm install

FROM deps AS build
COPY apps ./apps
COPY packages ./packages
RUN pnpm -r build

FROM build AS api
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "apps/api/dist/index.js"]

FROM build AS worker
ENV NODE_ENV=production
CMD ["node", "apps/worker/dist/index.js"]
