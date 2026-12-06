FROM node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7 AS build
WORKDIR /workspace
COPY . .
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7 AS runtime
WORKDIR /workspace
ENV NODE_ENV=production PORT=8080
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/server/dist ./server/dist
COPY --from=build --chown=node:node /workspace/server/db ./server/db
COPY --from=build --chown=node:node /workspace/server/package.json ./server/package.json
COPY --from=build --chown=node:node /workspace/web/dist ./web/dist
COPY --from=build --chown=node:node /workspace/dev/checks/runtime-env.mjs /workspace/dev/checks/connection-env.mjs ./dev/checks/
USER node
EXPOSE 8080
# Same image: node dev/checks/runtime-env.mjs migrate
CMD ["node", "dev/checks/runtime-env.mjs", "app"]
