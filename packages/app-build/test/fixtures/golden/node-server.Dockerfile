# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS deps
ENV NODE_ENV=development
WORKDIR /app
COPY package.json ./
RUN npm install

FROM deps AS build
ENV NODE_ENV=production
COPY . .
RUN npm prune --omit=dev

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runtime
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
WORKDIR /app
COPY --chown=node:node --from=build /app ./
USER node
EXPOSE 3000
CMD ["sh", "-c", "exec npm run start"]
