# syntax=docker/dockerfile:1
# Kept out of the server's image: LanceDB's native library is larger than the
# whole server, and is needed once.
FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
# LanceDB brings optional machine-learning packages the export never loads.
RUN npm ci --omit=dev && rm -rf node_modules/onnxruntime-* node_modules/@huggingface /root/.npm
COPY src ./src
ENTRYPOINT ["node", "/app/src/index.ts"]
