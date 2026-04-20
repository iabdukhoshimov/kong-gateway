package handlers

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"
	productv1 "github.com/kong-test/golang/gen/product"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type ProductHandler struct {
	productv1.UnimplementedProductServiceServer
	mu    sync.RWMutex
	store map[string]*productv1.Product
}

func NewProductHandler() *ProductHandler {
	h := &ProductHandler{store: make(map[string]*productv1.Product)}
	h.seed()
	return h
}

func (h *ProductHandler) seed() {
	now := timestamppb.New(time.Now())
	products := []*productv1.Product{
		{Id: uuid.NewString(), Name: "Laptop", Description: "High-end laptop", Price: 1299.99, Stock: 50, Category: "electronics", CreatedAt: now, UpdatedAt: now},
		{Id: uuid.NewString(), Name: "Desk Chair", Description: "Ergonomic chair", Price: 399.99, Stock: 120, Category: "furniture", CreatedAt: now, UpdatedAt: now},
		{Id: uuid.NewString(), Name: "Coffee Mug", Description: "Ceramic mug", Price: 14.99, Stock: 500, Category: "kitchen", CreatedAt: now, UpdatedAt: now},
	}
	for _, p := range products {
		h.store[p.Id] = p
	}
}

func (h *ProductHandler) CreateProduct(_ context.Context, req *productv1.CreateProductRequest) (*productv1.Product, error) {
	now := timestamppb.New(time.Now())
	p := &productv1.Product{
		Id:          uuid.NewString(),
		Name:        req.Name,
		Description: req.Description,
		Price:       req.Price,
		Stock:       req.Stock,
		Category:    req.Category,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	h.mu.Lock()
	h.store[p.Id] = p
	h.mu.Unlock()
	return p, nil
}

func (h *ProductHandler) GetProduct(_ context.Context, req *productv1.GetProductRequest) (*productv1.Product, error) {
	h.mu.RLock()
	p, ok := h.store[req.Id]
	h.mu.RUnlock()
	if !ok {
		return nil, status.Errorf(codes.NotFound, "product %q not found", req.Id)
	}
	return p, nil
}

func (h *ProductHandler) ListProducts(_ context.Context, req *productv1.ListProductsRequest) (*productv1.ListProductsResponse, error) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	all := make([]*productv1.Product, 0, len(h.store))
	for _, p := range h.store {
		if req.Category == "" || p.Category == req.Category {
			all = append(all, p)
		}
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
		return &productv1.ListProductsResponse{Total: int32(len(all)), Page: int32(page)}, nil
	}
	if end > len(all) {
		end = len(all)
	}
	return &productv1.ListProductsResponse{
		Products: all[start:end],
		Total:    int32(len(all)),
		Page:     int32(page),
	}, nil
}

func (h *ProductHandler) UpdateProduct(_ context.Context, req *productv1.UpdateProductRequest) (*productv1.Product, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	p, ok := h.store[req.Id]
	if !ok {
		return nil, status.Errorf(codes.NotFound, "product %q not found", req.Id)
	}
	if req.Name != "" {
		p.Name = req.Name
	}
	if req.Description != "" {
		p.Description = req.Description
	}
	if req.Price > 0 {
		p.Price = req.Price
	}
	if req.Stock >= 0 {
		p.Stock = req.Stock
	}
	if req.Category != "" {
		p.Category = req.Category
	}
	p.UpdatedAt = timestamppb.New(time.Now())
	return p, nil
}

func (h *ProductHandler) DeleteProduct(_ context.Context, req *productv1.DeleteProductRequest) (*emptypb.Empty, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if _, ok := h.store[req.Id]; !ok {
		return nil, status.Errorf(codes.NotFound, "product %q not found", req.Id)
	}
	delete(h.store, req.Id)
	return &emptypb.Empty{}, nil
}
