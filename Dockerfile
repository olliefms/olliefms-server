# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# The same output as `npm run build`, without checking types, which CI does and
# which needs more memory than some builders have (docs/design/macos-containers.md).
RUN npm run build:image

# Production install. npm ci --omit=dev still installs packages the lockfile
# marks devOptional (drizzle-kit, vitest, esbuild and what they need), so
# prune.ts removes every package production does not reach, and fails the build
# if the tree is then not what the lockfile says. How it decides, and why npm's
# own flags are not enough: docs/design/container-image.md.
FROM node:24-bookworm-slim AS runtime-deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --omit=peer
COPY scripts/image ./scripts/image
RUN node scripts/image/prune.ts /app

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd -r -u 10001 olliefms
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Context files are mode 640 (umask 027). COPY keeps that mode, so
# package.json and the migration SQL copied into dist/ are not readable
# by uid 10001. a+rX adds read, and execute on directories, and adds no
# write bits. node_modules is created in the runtime-deps stage as
# 644/755, so this does not walk it.
RUN chmod -R a+rX package.json dist
# Where DOCUMENT_STORE=fs keeps document files in the image. Mount a volume
# here (docker-compose.yml does), or the files go with the container.
RUN mkdir -p /var/lib/olliefms/documents && chown -R olliefms /var/lib/olliefms && chmod 750 /var/lib/olliefms/documents
ENV DOCUMENT_STORE_PATH=/var/lib/olliefms/documents
# `docker compose exec server olliefms <command>`. The quoted delimiter keeps
# "$@" for the shell that runs it.
COPY --chmod=0755 <<"EOF" /usr/local/bin/olliefms
#!/bin/sh
exec node /app/dist/cli/index.js "$@"
EOF
USER olliefms
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://localhost:3000/v1/system/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
