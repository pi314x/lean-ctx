package dispatcher

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// Run wires the queue, the worker pool and the health server, and blocks until SIGINT/SIGTERM.
func Run() error {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	queue := NewPriorityQueue()
	pool, err := NewWorkerPool(PoolConfig{Workers: 8, MaxAttempts: 6, JobTimeout: 20 * time.Second, Backoff: DefaultBackoff}, queue, logger)
	if err != nil {
		return err
	}
	pool.Register("shipment.label", func(ctx context.Context, job *Job) error {
		logger.Info("printing label", "job", job.ID)
		return nil
	})

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	pool.Start(ctx)

	health := NewHealth(pool)
	health.AddCheck("queue", func() error { return nil })
	server := &http.Server{Addr: ":9090", Handler: health, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("health server", "err", err)
		}
	}()

	<-ctx.Done()
	queue.Close()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = server.Shutdown(shutdownCtx)
	pool.Wait()
	return nil
}
