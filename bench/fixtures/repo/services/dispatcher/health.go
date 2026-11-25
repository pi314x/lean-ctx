package dispatcher

import (
	"encoding/json"
	"net/http"
	"sync"
	"time"
)

// Check is one named readiness probe.
type Check func() error

// Health serves /healthz (liveness) and /readyz (all checks pass) for the dispatcher.
type Health struct {
	mu      sync.RWMutex
	checks  map[string]Check
	started time.Time
	pool    *WorkerPool
}

// NewHealth creates the health endpoints for a pool.
func NewHealth(pool *WorkerPool) *Health {
	return &Health{checks: map[string]Check{}, started: time.Now(), pool: pool}
}

// AddCheck registers a readiness check.
func (h *Health) AddCheck(name string, check Check) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.checks[name] = check
}

// ServeHTTP answers liveness and readiness with a JSON body.
func (h *Health) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/healthz":
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uptime": time.Since(h.started).String()})
	case "/readyz":
		failures := map[string]string{}
		h.mu.RLock()
		for name, check := range h.checks {
			if err := check(); err != nil {
				failures[name] = err.Error()
			}
		}
		h.mu.RUnlock()
		status := http.StatusOK
		if len(failures) > 0 {
			status = http.StatusServiceUnavailable
		}
		writeJSON(w, status, map[string]any{
			"ready":      len(failures) == 0,
			"failures":   failures,
			"processed":  h.pool.stats.Processed.Load(),
			"deadLetter": h.pool.stats.DeadLetter.Load(),
		})
	default:
		http.NotFound(w, r)
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
