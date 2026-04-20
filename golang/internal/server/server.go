package server

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"

	"github.com/grpc-ecosystem/grpc-gateway/v2/runtime"
	"github.com/kong-test/golang/internal/handlers"
	"github.com/kong-test/golang/internal/middleware"

	healthv1 "github.com/kong-test/golang/gen/health"
	productv1 "github.com/kong-test/golang/gen/product"
	userv1 "github.com/kong-test/golang/gen/user"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/reflection"
)

type Config struct {
	GRPCPort int
	HTTPPort int
}

type Server struct {
	cfg    Config
	logger *slog.Logger
	grpc   *grpc.Server
}

func New(cfg Config, logger *slog.Logger) *Server {
	grpcSrv := grpc.NewServer(
		grpc.ChainUnaryInterceptor(
			middleware.UnaryLogging(logger),
		),
	)

	userH := handlers.NewUserHandler()
	productH := handlers.NewProductHandler()
	healthH := handlers.NewHealthHandler()

	userv1.RegisterUserServiceServer(grpcSrv, userH)
	productv1.RegisterProductServiceServer(grpcSrv, productH)
	healthv1.RegisterHealthServiceServer(grpcSrv, healthH)

	reflection.Register(grpcSrv)

	return &Server{cfg: cfg, logger: logger, grpc: grpcSrv}
}

func (s *Server) RunGRPC(ctx context.Context) error {
	addr := fmt.Sprintf(":%d", s.cfg.GRPCPort)
	lis, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("grpc listen: %w", err)
	}
	s.logger.Info("gRPC server listening", "addr", addr)
	go func() {
		<-ctx.Done()
		s.grpc.GracefulStop()
	}()
	return s.grpc.Serve(lis)
}

func (s *Server) RunHTTP(ctx context.Context) error {
	mux := runtime.NewServeMux()
	opts := []grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials())}
	grpcAddr := fmt.Sprintf("localhost:%d", s.cfg.GRPCPort)

	if err := userv1.RegisterUserServiceHandlerFromEndpoint(ctx, mux, grpcAddr, opts); err != nil {
		return fmt.Errorf("register user gateway: %w", err)
	}
	if err := productv1.RegisterProductServiceHandlerFromEndpoint(ctx, mux, grpcAddr, opts); err != nil {
		return fmt.Errorf("register product gateway: %w", err)
	}
	if err := healthv1.RegisterHealthServiceHandlerFromEndpoint(ctx, mux, grpcAddr, opts); err != nil {
		return fmt.Errorf("register health gateway: %w", err)
	}

	addr := fmt.Sprintf(":%d", s.cfg.HTTPPort)
	srv := &http.Server{Addr: addr, Handler: corsMiddleware(mux)}
	s.logger.Info("HTTP gateway listening", "addr", addr)

	go func() {
		<-ctx.Done()
		_ = srv.Shutdown(context.Background())
	}()
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
