FROM node:24-bookworm-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 TAXI_STANDALONE=1
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts
COPY next.config.ts next-env.d.ts tsconfig.json postcss.config.mjs .taxi-backend-origin ./
COPY src ./src
COPY public ./public
# Next resolves external rewrites at build time. The origin contains no credentials.
RUN BACKEND_ORIGIN="$(cat .taxi-backend-origin)" pnpm build

FROM node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=8080
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
USER node
CMD ["node", "server.js"]
