FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Production install. npm still installs devOptional peers (drizzle-kit
# and vitest, plus the esbuild and tsx they depend on) under
# --omit=dev --omit=peer. Delete those names and vite, including nested
# copies. Do not add --omit=optional: that can drop platform binaries
# the server needs.
FROM node:24-bookworm-slim AS runtime-deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --omit=peer \
 && find node_modules -depth -type d \( -name drizzle-kit -o -name esbuild -o -name tsx -o -name vite -o -name vitest \) -exec rm -rf {} + \
 && [ -z "$(find node_modules -type d \( -name drizzle-kit -o -name esbuild -o -name tsx -o -name vite -o -name vitest \))" ]

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd -r -u 10001 olliefms
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Context files keep the checkout mode. A 640 umask would leave package.json
# and the copied migration SQL unreadable by the runtime user. Node needs
# package.json for "type": "module" and the version, and boot reads the SQL.
RUN chmod -R a+rX /app
USER olliefms
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://localhost:3000/v1/system/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
