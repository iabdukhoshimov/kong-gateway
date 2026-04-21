'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = parseInt(process.env.HTTP_PORT || '3000', 10);
const RUNTIME = 'node';

app.use(express.json());

// ── Structured JSON logging ───────────────────────────────────────────────────
app.use((req, _res, next) => {
  process.stdout.write(JSON.stringify({
    time:   new Date().toISOString(),
    method: req.method,
    path:   req.path,
    query:  req.query,
    ip:     req.ip,
  }) + '\n');
  next();
});

// ── In-memory stores ──────────────────────────────────────────────────────────
const users    = new Map();
const products = new Map();

function now() { return new Date().toISOString(); }

function seedUsers() {
  const seed = [
    { id: uuidv4(), name: 'Alice', email: 'alice@example.com', role: 'admin' },
    { id: uuidv4(), name: 'Bob',   email: 'bob@example.com',   role: 'user'  },
  ];
  const ts = now();
  for (const u of seed) {
    users.set(u.id, { ...u, created_at: ts, updated_at: ts });
  }
}

function seedProducts() {
  const seed = [
    { id: uuidv4(), name: 'Laptop',     description: 'High-end laptop', price: 1299.99, stock: 50,  category: 'electronics' },
    { id: uuidv4(), name: 'Desk Chair', description: 'Ergonomic chair', price: 399.99,  stock: 120, category: 'furniture'   },
    { id: uuidv4(), name: 'Coffee Mug', description: 'Ceramic mug',     price: 14.99,   stock: 500, category: 'kitchen'     },
  ];
  const ts = now();
  for (const p of seed) {
    products.set(p.id, { ...p, created_at: ts, updated_at: ts });
  }
}

seedUsers();
seedProducts();

// ── Pagination helper ─────────────────────────────────────────────────────────
function paginate(items, query) {
  const pageSize = Math.max(1, parseInt(query.page_size || '10', 10));
  const page     = Math.max(1, parseInt(query.page     || '1',  10));
  const all      = [...items];
  const start    = (page - 1) * pageSize;
  return {
    items: all.slice(start, start + pageSize),
    total: all.length,
    page,
  };
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/v1/health', (_req, res) => {
  res.json({ status: 'SERVING', message: 'ok', runtime: RUNTIME });
});

app.get('/v1/ready', (_req, res) => {
  res.json({ status: 'SERVING', message: 'ready', runtime: RUNTIME });
});

// ── Users ─────────────────────────────────────────────────────────────────────
app.get('/v1/users', (req, res) => {
  const { items, total, page } = paginate(users.values(), req.query);
  res.json({ users: items, total, page });
});

app.post('/v1/users', (req, res) => {
  const { name, email, role } = req.body || {};
  if (!name || !email) {
    return res.status(400).json({ message: 'name and email are required' });
  }
  const ts   = now();
  const user = { id: uuidv4(), name, email, role: role || 'user', created_at: ts, updated_at: ts };
  users.set(user.id, user);
  res.json(user);
});

app.get('/v1/users/:id', (req, res) => {
  const user = users.get(req.params.id);
  if (!user) return res.status(404).json({ message: `user "${req.params.id}" not found` });
  res.json(user);
});

app.put('/v1/users/:id', (req, res) => {
  const user = users.get(req.params.id);
  if (!user) return res.status(404).json({ message: `user "${req.params.id}" not found` });
  const { name, email, role } = req.body || {};
  if (name)  user.name  = name;
  if (email) user.email = email;
  if (role)  user.role  = role;
  user.updated_at = now();
  res.json(user);
});

app.delete('/v1/users/:id', (req, res) => {
  if (!users.has(req.params.id)) {
    return res.status(404).json({ message: `user "${req.params.id}" not found` });
  }
  users.delete(req.params.id);
  res.json({});
});

// ── Products ──────────────────────────────────────────────────────────────────
app.get('/v1/products', (req, res) => {
  const { category } = req.query;
  const filtered = category
    ? [...products.values()].filter(p => p.category === category)
    : [...products.values()];
  const { items, total, page } = paginate(filtered, req.query);
  res.json({ products: items, total, page });
});

app.post('/v1/products', (req, res) => {
  const { name, description, price, stock, category } = req.body || {};
  if (!name) return res.status(400).json({ message: 'name is required' });
  const ts      = now();
  const product = {
    id: uuidv4(), name, description: description || '', price: price || 0,
    stock: stock || 0, category: category || '', created_at: ts, updated_at: ts,
  };
  products.set(product.id, product);
  res.json(product);
});

app.get('/v1/products/:id', (req, res) => {
  const product = products.get(req.params.id);
  if (!product) return res.status(404).json({ message: `product "${req.params.id}" not found` });
  res.json(product);
});

app.put('/v1/products/:id', (req, res) => {
  const product = products.get(req.params.id);
  if (!product) return res.status(404).json({ message: `product "${req.params.id}" not found` });
  const { name, description, price, stock, category } = req.body || {};
  if (name)                      product.name        = name;
  if (description !== undefined) product.description = description;
  if (price       >  0)          product.price       = price;
  if (stock       >= 0)          product.stock       = stock;
  if (category)                  product.category    = category;
  product.updated_at = now();
  res.json(product);
});

app.delete('/v1/products/:id', (req, res) => {
  if (!products.has(req.params.id)) {
    return res.status(404).json({ message: `product "${req.params.id}" not found` });
  }
  products.delete(req.params.id);
  res.json({});
});

// ── 404 catch-all ─────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ message: 'not found' });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const server = app.listen(PORT, () => {
  process.stdout.write(JSON.stringify({
    time:    new Date().toISOString(),
    msg:     'server started',
    port:    PORT,
    runtime: RUNTIME,
  }) + '\n');
});

// Graceful shutdown
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT',  () => server.close(() => process.exit(0)));
