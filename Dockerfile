FROM node:22-alpine
WORKDIR /app
COPY server/ ./
ENTRYPOINT ["node", "bin/sortviral-mcp.js"]
