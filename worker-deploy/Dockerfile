FROM node:22-bookworm-slim
WORKDIR /app
COPY --chown=node:node worker/resident/ ./worker/resident/
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production WORKER_STATE_PATH=/data/resident.sqlite WORKER_HEALTH_HOST=127.0.0.1 WORKER_HEALTH_PORT=8788
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:8788/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "worker/resident/main.mjs"]
