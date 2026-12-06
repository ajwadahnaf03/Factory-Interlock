# --- build the operator console ---
FROM node:22-slim AS console
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm install
COPY frontend/ ./
RUN npm run build

# --- API + static console in one process ---
FROM node:22-slim
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm install
COPY backend/ ./
COPY --from=console /app/frontend/dist /app/frontend/dist
ENV PORT=4000 DB_PATH=/data/interlock.db
RUN mkdir -p /data
EXPOSE 4000
CMD ["npx", "tsx", "src/main.ts"]
