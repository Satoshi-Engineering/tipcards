#!/bin/sh

TEST_FILE=$1

if [ -z "$TEST_FILE" ]; then
  echo "Usage: $0 <path-to-test-file>"
  exit 1
fi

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
  "node:${NODE_VERSION}-bookworm-slim" /bin/bash \
  -c "npm run backend-test-one-integration-route $TEST_FILE"
