# ---- 构建前端 ----
FROM node:24-alpine AS build
WORKDIR /app
RUN npm i -g pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json vite.config.ts ./
COPY src ./src
RUN pnpm build

# ---- 运行 ----
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
ENV HOST=0.0.0.0
ENV DATABASE_PATH=/data/yuqing.db
# curl：部分网站会拦截 Node 自带的 HTTP 客户端，采集优先用 curl；tzdata：北京时间
RUN apk add --no-cache curl ca-certificates tzdata
COPY package.json pnpm-lock.yaml ./
RUN npm i -g pnpm@10 \
    && pnpm install --frozen-lockfile --prod \
    && npm uninstall -g pnpm \
    && rm -rf /root/.local/share/pnpm /root/.npm /tmp/*
COPY --from=build /app/dist ./dist
COPY src/server ./src/server
COPY src/shared ./src/shared
# 本机采集器：后台「本机采集器」页打 Windows / Mac 安装包时要用
COPY scripts ./scripts
COPY tsconfig.json ./
RUN mkdir -p /data
EXPOSE 8788
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8788/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--no-warnings", "src/server/index.ts"]
