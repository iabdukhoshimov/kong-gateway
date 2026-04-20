#!/usr/bin/env bash
set -euo pipefail

PROTO_DIR="proto"
OUT_DIR="gen"
GOOGLEAPIS_DIR="$(go env GOPATH)/pkg/mod/github.com/grpc-ecosystem/grpc-gateway@v1.16.0/third_party/googleapis"

for svc in user product health; do
  protoc \
    -I "${PROTO_DIR}" \
    -I "${GOOGLEAPIS_DIR}" \
    --go_out="${OUT_DIR}" \
    --go_opt=paths=source_relative \
    --go-grpc_out="${OUT_DIR}" \
    --go-grpc_opt=paths=source_relative \
    --grpc-gateway_out="${OUT_DIR}" \
    --grpc-gateway_opt=paths=source_relative \
    "${PROTO_DIR}/${svc}/${svc}.proto"
done

echo "Proto generation complete."
