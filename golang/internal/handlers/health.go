package handlers

import (
	"context"

	healthv1 "github.com/kong-test/golang/gen/health"
)

type HealthHandler struct {
	healthv1.UnimplementedHealthServiceServer
}

func NewHealthHandler() *HealthHandler {
	return &HealthHandler{}
}

func (h *HealthHandler) Check(_ context.Context, _ *healthv1.HealthCheckRequest) (*healthv1.HealthCheckResponse, error) {
	return &healthv1.HealthCheckResponse{
		Status:  healthv1.HealthCheckResponse_SERVING,
		Message: "ok",
	}, nil
}

func (h *HealthHandler) Ready(_ context.Context, _ *healthv1.HealthCheckRequest) (*healthv1.HealthCheckResponse, error) {
	return &healthv1.HealthCheckResponse{
		Status:  healthv1.HealthCheckResponse_SERVING,
		Message: "ready",
	}, nil
}
