package handlers

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"
	userv1 "github.com/kong-test/golang/gen/user"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type UserHandler struct {
	userv1.UnimplementedUserServiceServer
	mu    sync.RWMutex
	store map[string]*userv1.User
}

func NewUserHandler() *UserHandler {
	h := &UserHandler{store: make(map[string]*userv1.User)}
	h.seed()
	return h
}

func (h *UserHandler) seed() {
	now := timestamppb.New(time.Now())
	users := []*userv1.User{
		{Id: uuid.NewString(), Name: "Alice", Email: "alice@example.com", Role: "admin", CreatedAt: now, UpdatedAt: now},
		{Id: uuid.NewString(), Name: "Bob", Email: "bob@example.com", Role: "user", CreatedAt: now, UpdatedAt: now},
	}
	for _, u := range users {
		h.store[u.Id] = u
	}
}

func (h *UserHandler) CreateUser(_ context.Context, req *userv1.CreateUserRequest) (*userv1.User, error) {
	now := timestamppb.New(time.Now())
	u := &userv1.User{
		Id:        uuid.NewString(),
		Name:      req.Name,
		Email:     req.Email,
		Role:      req.Role,
		CreatedAt: now,
		UpdatedAt: now,
	}
	h.mu.Lock()
	h.store[u.Id] = u
	h.mu.Unlock()
	return u, nil
}

func (h *UserHandler) GetUser(_ context.Context, req *userv1.GetUserRequest) (*userv1.User, error) {
	h.mu.RLock()
	u, ok := h.store[req.Id]
	h.mu.RUnlock()
	if !ok {
		return nil, status.Errorf(codes.NotFound, "user %q not found", req.Id)
	}
	return u, nil
}

func (h *UserHandler) ListUsers(_ context.Context, req *userv1.ListUsersRequest) (*userv1.ListUsersResponse, error) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	all := make([]*userv1.User, 0, len(h.store))
	for _, u := range h.store {
		all = append(all, u)
	}

	pageSize := int(req.PageSize)
	if pageSize <= 0 {
		pageSize = 10
	}
	page := int(req.Page)
	if page <= 0 {
		page = 1
	}
	start := (page - 1) * pageSize
	end := start + pageSize
	if start >= len(all) {
		return &userv1.ListUsersResponse{Total: int32(len(all)), Page: int32(page)}, nil
	}
	if end > len(all) {
		end = len(all)
	}
	return &userv1.ListUsersResponse{
		Users: all[start:end],
		Total: int32(len(all)),
		Page:  int32(page),
	}, nil
}

func (h *UserHandler) UpdateUser(_ context.Context, req *userv1.UpdateUserRequest) (*userv1.User, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	u, ok := h.store[req.Id]
	if !ok {
		return nil, status.Errorf(codes.NotFound, "user %q not found", req.Id)
	}
	if req.Name != "" {
		u.Name = req.Name
	}
	if req.Email != "" {
		u.Email = req.Email
	}
	if req.Role != "" {
		u.Role = req.Role
	}
	u.UpdatedAt = timestamppb.New(time.Now())
	return u, nil
}

func (h *UserHandler) DeleteUser(_ context.Context, req *userv1.DeleteUserRequest) (*emptypb.Empty, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if _, ok := h.store[req.Id]; !ok {
		return nil, status.Errorf(codes.NotFound, "user %q not found", req.Id)
	}
	delete(h.store, req.Id)
	return &emptypb.Empty{}, nil
}
