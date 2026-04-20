.PHONY: generate build run tidy install-tools

BINARY=bin/server

install-tools:
	go install google.golang.org/protobuf/cmd/protoc-gen-go@latest
	go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest
	go install github.com/grpc-ecosystem/grpc-gateway/v2/protoc-gen-grpc-gateway@latest

generate:
	bash scripts/generate.sh

tidy:
	go mod tidy

build: tidy
	go build -o $(BINARY) ./cmd/server

run: build
	./$(BINARY)

docker-build:
	docker build -t kong-test-app:latest .
