MAIN=server.ts
MEMORY=512
VERSION=recommended
DISPLAY_NAME=PainelSync
SUBDOMAIN=painelsync
START=npm run build && NODE_ENV=production npx tsx server.ts
