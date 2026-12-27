FROM node:22-alpine
RUN apk add --no-cache nginx
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
USER node
EXPOSE 8080
CMD ["node", "deploy/start.ts"]
