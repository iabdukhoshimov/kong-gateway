.PHONY: up down restart logs ps test demo clean rebuild k6 k6-smoke k6-load k6-stress k6-spike k6-soak k6-monitor

up:
	docker-compose up -d --build

down:
	docker-compose down

restart: down up

rebuild:
	docker-compose build --no-cache app-1 app-2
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
	  --stage 0s:2,30s:2,35s:0 \
	  k6/load-test.js

k6-load:
	k6 run --env SCENARIO=load \
	  --stage 1m:50,3m:50,30s:0 \
	  k6/load-test.js

k6-stress:
	k6 run --env SCENARIO=stress \
	  --stage 1m:100,2m:200,1m:300,2m:300,1m:0 \
	  k6/load-test.js

k6-spike:
	k6 run --env SCENARIO=spike \
	  --stage 10s:5,10s:500,1m:500,10s:5,30s:5 \
	  k6/load-test.js

k6-soak:
	k6 run --env SCENARIO=soak \
	  --vus 20 --duration 10m \
	  k6/load-test.js

# Run k6 load test + collect docker stats side by side
k6-monitor:
	@chmod +x k6/monitor.sh
	@mkdir -p k6/results
	@bash k6/monitor.sh & MONITOR_PID=$$!; \
	  k6 run --env SCENARIO=load \
	    --stage 1m:50,3m:50,30s:0 \
	    --out csv=k6/results/k6-$(shell date +%Y%m%d-%H%M%S).csv \
	    k6/load-test.js; \
	  kill $$MONITOR_PID 2>/dev/null; wait $$MONITOR_PID 2>/dev/null; true
