#!/bin/sh

NODE_VERSION=$(cat .nvmrc) || exit 1
NODE_VERSION=${NODE_VERSION#v}

SYSTEM_ARCHITECTURE=$(uname -m)
NODE_MODULES_DIR=$(pwd)/node_modules

if [ "$SYSTEM_ARCHITECTURE" = "arm64" ]; then
  NODE_MODULES_DIR=$(pwd)/node_modules_docker
fi

docker run --rm \
  --network=tipcards-localhost \
  -v $(pwd):/app \
  -v $NODE_MODULES_DIR:/app/node_modules \
  -w /app \
  -e NODE_EXTRA_CA_CERTS=/app/scripts/docker/nginx/certs/rootCA.pem \
  "${CI_DEPENDENCY_PROXY_GROUP_IMAGE_PREFIX:-docker.io}/node:${NODE_VERSION}-bookworm-slim" /bin/bash \
  -c "npm run backend-test-integration -- --maxWorkers=3 --testTimeout=50000"
