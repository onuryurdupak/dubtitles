PORT := 8765
LOG_DIR := $(HOME)/Library/Logs/dubtitles
LOG := $(LOG_DIR)/companion.log

# PIDs of the companion listening on its port (empty if it isn't running).
# Only processes whose command line mentions dubtitles are counted.
find_companion = for pid in $$(lsof -nP -t -iTCP:$(PORT) -sTCP:LISTEN 2>/dev/null); do \
		ps -o command= -p $$pid | grep -q dubtitles && echo $$pid; \
	done

.PHONY: start stop

start:
	@pids=$$($(find_companion)); \
	if [ -n "$$pids" ]; then \
		echo "Companion is already running (pid $$pids)."; \
		exit 0; \
	fi; \
	mkdir -p "$(LOG_DIR)"; \
	(cd companion && exec nohup uv run dubtitles serve >> "$(LOG)" 2>&1 < /dev/null) & \
	for i in $$(seq 1 60); do \
		pids=$$($(find_companion)); \
		if [ -n "$$pids" ]; then \
			echo "Companion started (pid $$pids), log: $(LOG)"; \
			exit 0; \
		fi; \
		sleep 0.5; \
	done; \
	echo "Companion did not start within 30 seconds. See $(LOG)"; \
	exit 1

stop:
	@pids=$$($(find_companion)); \
	if [ -z "$$pids" ]; then \
		echo "Companion is not running."; \
		exit 0; \
	fi; \
	kill -TERM $$pids; \
	for i in $$(seq 1 20); do \
		if ! kill -0 $$pids 2>/dev/null; then \
			echo "Companion stopped (pid $$pids)."; \
			exit 0; \
		fi; \
		sleep 0.5; \
	done; \
	echo "Sent SIGTERM to pid $$pids, but it is still running."; \
	exit 1
