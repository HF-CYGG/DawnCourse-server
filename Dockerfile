#
# 文件说明：Dawn Course 服务端单容器镜像构建文件。
# 实现逻辑：
# 1. 第一阶段构建 llm-backend 的 TypeScript 产物与生产依赖；
# 2. 第二阶段构建 Vue 3 运维后台（admin-web）静态资源；
# 3. 第三阶段锁定与现网一致的 nginx:1.29.4-alpine 基础镜像（避免 Alpine 跨大版本升级引发 PG_VERSION 不兼容），
#    内置 PostgreSQL、Redis、script-runner、llm-backend 与 Nginx，确保旧 /data 与 /shared/parsers 卷无缝升级。
#
ARG DOCKER_HUB_MIRROR=m.daocloud.io/docker.io/library
ARG NGINX_ALPINE_TAG=1.29.4-alpine

FROM ${DOCKER_HUB_MIRROR}/node:20-alpine AS backend-build
ARG NPM_REGISTRY=https://registry.npmjs.org/
WORKDIR /app/llm-backend
COPY ./llm-backend/package.json ./llm-backend/package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" && npm ci
COPY ./llm-backend/tsconfig.json ./
COPY ./llm-backend/src ./src
RUN npm run build && npm prune --omit=dev

FROM ${DOCKER_HUB_MIRROR}/node:20-alpine AS admin-web-build
ARG NPM_REGISTRY=https://registry.npmjs.org/
WORKDIR /app/admin-web
COPY ./admin-web/package.json ./admin-web/package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" && npm ci
COPY ./admin-web/ ./
RUN npm run build

FROM ${DOCKER_HUB_MIRROR}/nginx:${NGINX_ALPINE_TAG}
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN apk add --no-cache nodejs npm redis postgresql postgresql-client
WORKDIR /app

COPY ./html /usr/share/nginx/html
RUN rm -rf /usr/share/nginx/html/admin/assets
COPY --from=admin-web-build /app/html/admin /usr/share/nginx/html/admin
COPY ./version.json /usr/share/nginx/html/version.json
COPY ./nginx.conf /etc/nginx/nginx.conf

COPY ./llm-backend/package.json /app/llm-backend/package.json
COPY ./llm-backend/migrations /app/llm-backend/migrations
COPY --from=backend-build /app/llm-backend/node_modules /app/llm-backend/node_modules
COPY --from=backend-build /app/llm-backend/dist /app/llm-backend/dist

COPY ./script-runner/package.json /app/script-runner/package.json
COPY ./script-runner/runner.js /app/script-runner/runner.js

COPY ./scripts /app/scripts

COPY ./start.sh /app/start.sh
RUN chmod +x /app/start.sh && mkdir -p /shared/parsers /data /data/backups /run/redis /run/postgresql
VOLUME ["/shared/parsers", "/data"]
EXPOSE 80
EXPOSE 15000
# 单容器镜像与 docker-compose 共用同一健康检查口径，确认 nginx 与后端链路都可用。
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 CMD wget -q -O - http://127.0.0.1/health >/dev/null 2>&1 || exit 1
CMD ["/app/start.sh"]
