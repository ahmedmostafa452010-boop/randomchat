# ---- build stage -----------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY backend ./backend
COPY websocket ./websocket
COPY matching ./matching
COPY database ./database
COPY redis ./redis
COPY monitoring ./monitoring
COPY config ./config
COPY tests ./tests
COPY frontend ./frontend
RUN npm run build

# ---- runtime stage ---------------------------------------------------------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/frontend ./frontend
COPY --from=build /app/database/migrations ./database/migrations

USER node
# Hugging Face Spaces routes to 7860 by default; docker-compose overrides PORT=8080.
ENV PORT=7860
EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/backend/main.js"]
