.PHONY: up down restart restart-go restart-node restart-kong restart-all bootstrap logs logs-go logs-node ps test demo clean rebuild rebuild-node k6 k6-smoke k6-load k6-stress k6-spike k6-soak k6-all-upstreams k6-monitor

up:
	docker-compose up -d --build

down:
	docker-compose down

restart: down up

# ── Targeted restarts (no rebuild, no downtime on other services) ─────────────
restart-go:
	docker-compose restart app-1 app-2

restart-node:
	docker-compose restart node-1 node-2

restart-kong:
	docker-compose restart kong

restart-all:
	docker-compose restart app-1 app-2 node-1 node-2 kong

# Re-run the Kong bootstrap script against the live Kong instance.
# Use this after make up when new routes/plugins have been added to bootstrap.sh.
bootstrap:
	KONG_ADMIN=http://localhost:8001 bash kong/scripts/bootstrap.sh

# ── Logs per service group ────────────────────────────────────────────────────
logs-go:
	docker-compose logs -f app-1 app-2

logs-node:
	docker-compose logs -f node-1 node-2

rebuild:
	docker-compose build --no-cache app-1 app-2
	docker-compose up -d

rebuild-node:
	docker-compose build --no-cache node-1 node-2
	docker-compose up -d

logs:
	docker-compose logs -f kong app-1 app-2

ps:
	docker-compose ps

test:
	bash kong/scripts/test.sh

demo:
	@chmod +x kong/scripts/demo.sh
	@bash kong/scripts/demo.sh

# Watch Kong Admin API — list services/routes/plugins
admin-info:
	@echo "=== Services ===" && curl -s http://localhost:8001/services | python3 -m json.tool
	@echo "=== Routes ===" && curl -s http://localhost:8001/routes | python3 -m json.tool
	@echo "=== Plugins ===" && curl -s http://localhost:8001/plugins | python3 -m json.tool
	@echo "=== Upstreams ===" && curl -s http://localhost:8001/upstreams | python3 -m json.tool

clean:
	docker-compose down -v --remove-orphans
	docker image rm -f kong-test-app 2>/dev/null || true

# ── k6 load tests ─────────────────────────────────────────────────────────────
# Run all 5 scenarios (~34 min total), save results to k6/results/
k6:
	@mkdir -p k6/results
	k6 run --out csv=k6/results/full-$(shell date +%Y%m%d-%H%M%S).csv k6/load-test.js

# Run a single named scenario (starts immediately, no staggered timing)
k6-smoke:
	k6 run --env SCENARIO=smoke k6/load-test.js

k6-load:
	k6 run --env SCENARIO=load k6/load-test.js

k6-stress:
	k6 run --env SCENARIO=stress k6/load-test.js

k6-spike:
	k6 run --env SCENARIO=spike k6/load-test.js

k6-soak:
	k6 run --env SCENARIO=soak k6/load-test.js

k6-all-upstreams:
	k6 run --env SCENARIO=smoke k6/load-test.js

# Run k6 load test + collect docker stats side by side
k6-monitor:
	@chmod +x k6/monitor.sh
	@mkdir -p k6/results
	@bash k6/monitor.sh & MONITOR_PID=$$!; \
	  k6 run --env SCENARIO=load \
	    --out csv=k6/results/k6-$(shell date +%Y%m%d-%H%M%S).csv \
	    k6/load-test.js; \
	  kill $$MONITOR_PID 2>/dev/null; wait $$MONITOR_PID 2>/dev/null; true
