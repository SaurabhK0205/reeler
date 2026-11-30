# Use official Node.js 24 Alpine image for minimal footprint and native TypeScript support
FROM node:24-alpine

# Apply Alpine security updates so the runtime image does not retain patched base packages.
RUN apk upgrade --no-cache

WORKDIR /app

# Install dependencies with frozen lockfile, omitting devDependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copy application source code and static web interface assets
COPY src/ ./src/
COPY public/ ./public/

# Run the web process without root privileges.
USER node

# Set production environment defaults
ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# Health check endpoint for Koyeb, container orchestrators, and uptime monitors
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/api/health || exit 1

# Launch the server using Node 24 native experimental type-stripping
CMD ["node", "--experimental-strip-types", "src/server.ts"]
