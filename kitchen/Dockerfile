FROM node:24-alpine
WORKDIR /app
COPY server.mjs publish.pub ./
COPY site ./site
CMD ["node", "server.mjs"]
