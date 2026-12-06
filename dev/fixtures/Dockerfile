FROM node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7 AS build
WORKDIR /workspace
COPY . .
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7
WORKDIR /workspace
ENV NODE_ENV=production PORT=8080 FIXTURE_SEED_PATH=/workspace/dev/checks/fixtures-seed.json
COPY --from=build --chown=node:node /workspace/node_modules ./node_modules
COPY --from=build --chown=node:node /workspace/dev/fixtures ./dev/fixtures
COPY --from=build --chown=node:node /workspace/dev/checks/fixture-runtime.mjs /workspace/dev/checks/fixtures-seed.json /workspace/dev/checks/fixture-entrypoint.sh ./dev/checks/
USER node
EXPOSE 8080
ENTRYPOINT ["sh", "dev/checks/fixture-entrypoint.sh"]
