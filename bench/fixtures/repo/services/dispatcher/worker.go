package dispatcher

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

// Handler processes one job. Returning a PermanentError stops retries.
type Handler func(ctx context.Context, job *Job) error

// PermanentError marks a failure that retrying cannot fix.
type PermanentError struct{ Err error }

func (e PermanentError) Error() string { return "permanent: " + e.Err.Error() }
func (e PermanentError) Unwrap() error { return e.Err }

// PoolConfig configures a worker pool.
type PoolConfig struct {
	Workers     int
	MaxAttempts int
	JobTimeout  time.Duration
	Backoff     Backoff
}

// Stats are counters a pool exposes for metrics.
type Stats struct {
	Processed atomic.Int64
	Failed    atomic.Int64
	Retried   atomic.Int64
	DeadLetter atomic.Int64
}

// WorkerPool pulls jobs from a queue and runs them with a fixed number of goroutines.
type WorkerPool struct {
	cfg      PoolConfig
	queue    *PriorityQueue
	handlers map[string]Handler
	dead     chan *Job
	stats    Stats
	wg       sync.WaitGroup
	logger   *slog.Logger
}

// NewWorkerPool validates the configuration and creates a pool.
func NewWorkerPool(cfg PoolConfig, queue *PriorityQueue, logger *slog.Logger) (*WorkerPool, error) {
	if cfg.Workers <= 0 {
		return nil, fmt.Errorf("workers must be positive, got %d", cfg.Workers)
	}
	if cfg.MaxAttempts <= 0 {
		cfg.MaxAttempts = 5
	}
	if cfg.JobTimeout == 0 {
		cfg.JobTimeout = 30 * time.Second
	}
	return &WorkerPool{cfg: cfg, queue: queue, handlers: map[string]Handler{}, dead: make(chan *Job, 1024), logger: logger}, nil
}

// Register binds a handler to a job kind.
func (p *WorkerPool) Register(kind string, handler Handler) {
	p.handlers[kind] = handler
}

// Start launches the workers. They stop when ctx is cancelled or the queue is closed.
func (p *WorkerPool) Start(ctx context.Context) {
	for i := 0; i < p.cfg.Workers; i++ {
		p.wg.Add(1)
		go p.loop(ctx, i)
	}
}

// Wait blocks until every worker has returned.
func (p *WorkerPool) Wait() { p.wg.Wait() }

// DeadLetters delivers jobs that exhausted their attempts or failed permanently.
func (p *WorkerPool) DeadLetters() <-chan *Job { return p.dead }

func (p *WorkerPool) loop(ctx context.Context, id int) {
	defer p.wg.Done()
	for {
		job, err := p.queue.Pop()
		if errors.Is(err, ErrQueueClosed) {
			return
		}
		select {
		case <-ctx.Done():
			p.queue.Push(job)
			return
		default:
		}
		p.runOne(ctx, id, job)
	}
}

// runOne executes a job with a timeout and decides between done, retry and dead letter.
func (p *WorkerPool) runOne(ctx context.Context, worker int, job *Job) {
	handler, ok := p.handlers[job.Kind]
	if !ok {
		p.logger.Error("no handler", "kind", job.Kind, "job", job.ID)
		p.deadLetter(job)
		return
	}
	jobCtx, cancel := context.WithTimeout(ctx, p.cfg.JobTimeout)
	defer cancel()
	job.Attempts++
	err := safeCall(jobCtx, handler, job)
	if err == nil {
		p.stats.Processed.Add(1)
		return
	}
	p.stats.Failed.Add(1)
	var permanent PermanentError
	if errors.As(err, &permanent) || job.Attempts >= p.cfg.MaxAttempts {
		p.logger.Warn("job failed for good", "job", job.ID, "attempts", job.Attempts, "err", err)
		p.deadLetter(job)
		return
	}
	delay := p.cfg.Backoff.Delay(job.Attempts)
	job.NotBefore = time.Now().Add(delay)
	p.stats.Retried.Add(1)
	p.logger.Info("retrying job", "job", job.ID, "worker", worker, "in", delay)
	p.queue.Push(job)
}

// safeCall turns a panic in a handler into an error so one bad job cannot kill a worker.
func safeCall(ctx context.Context, handler Handler, job *Job) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("handler panicked: %v", r)
		}
	}()
	return handler(ctx, job)
}

func (p *WorkerPool) deadLetter(job *Job) {
	p.stats.DeadLetter.Add(1)
	select {
	case p.dead <- job:
	default:
		p.logger.Error("dead letter channel full, dropping job", "job", job.ID)
	}
}
