package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/kong-test/golang/internal/server"
	"golang.org/x/sync/errgroup"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	cfg := server.Config{
		GRPCPort: envInt("GRPC_PORT", 50051),
		HTTPPort: envInt("HTTP_PORT", 8080),
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	srv := server.New(cfg, logger)

	g, gCtx := errgroup.WithContext(ctx)
	g.Go(func() error { return srv.RunGRPC(gCtx) })
	g.Go(func() error { return srv.RunHTTP(gCtx) })

	if err := g.Wait(); err != nil && err != context.Canceled {
		logger.Error("server error", "err", err)
		os.Exit(1)
	}
}

func envInt(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		var n int
		if _, err := fmt.Sscanf(v, "%d", &n); err == nil {
			return n
		}
	}
	return fallback
}
