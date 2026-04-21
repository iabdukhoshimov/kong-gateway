.PHONY: up down restart restart-go restart-node restart-kong restart-all logs logs-go logs-node ps test demo clean rebuild rebuild-node k6 k6-smoke k6-load k6-stress k6-spike k6-soak k6-all-upstreams k6-monitor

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
# Run all scenarios (~30 min total)
k6:
	k6 run k6/load-test.js

# Run only a single scenario
k6-smoke:
	k6 run --env SCENARIO=smoke \
	  --vus 5 --duration 30s \
	  k6/load-test.js

k6-load:
	k6 run --env SCENARIO=load \
	  --stage 2m:150,3m:150,1m30s:0 \
	  k6/load-test.js

k6-stress:
	k6 run --env SCENARIO=stress \
	  --stage 2m:300,2m:600,2m:900,3m:900,3m:0 \
	  k6/load-test.js

k6-spike:
	k6 run --env SCENARIO=spike \
	  --stage 15s:20,30s:1500,2m:1500,30s:20,45s:20 \
	  k6/load-test.js

k6-soak:
	k6 run --env SCENARIO=soak \
	  --vus 60 --duration 10m \
	  k6/load-test.js

k6-all-upstreams:
	k6 run --env SCENARIO=smoke \
	  --vus 5 --duration 30s \
	  k6/load-test.js

# Run k6 load test + collect docker stats side by side
k6-monitor:
	@chmod +x k6/monitor.sh
	@mkdir -p k6/results
	@bash k6/monitor.sh & MONITOR_PID=$$!; \
	  k6 run --env SCENARIO=load \
	    --stage 2m:150,3m:150,1m30s:0 \
	    --out csv=k6/results/k6-$(shell date +%Y%m%d-%H%M%S).csv \
	    k6/load-test.js; \
	  kill $$MONITOR_PID 2>/dev/null; wait $$MONITOR_PID 2>/dev/null; true
