package dispatcher

import (
	"container/heap"
	"errors"
	"sync"
	"time"
)

// ErrQueueClosed is returned by Pop after Close.
var ErrQueueClosed = errors.New("queue closed")

// Job is one unit of dispatch work. Lower Priority values run first; ties run in arrival order.
type Job struct {
	ID         string
	Kind       string
	Priority   int
	Payload    []byte
	Attempts   int
	NotBefore  time.Time
	EnqueuedAt time.Time
	index      int
	seq        uint64
}

type jobHeap []*Job

func (h jobHeap) Len() int { return len(h) }

func (h jobHeap) Less(i, j int) bool {
	if h[i].Priority != h[j].Priority {
		return h[i].Priority < h[j].Priority
	}
	return h[i].seq < h[j].seq
}

func (h jobHeap) Swap(i, j int) {
	h[i], h[j] = h[j], h[i]
	h[i].index = i
	h[j].index = j
}

func (h *jobHeap) Push(x any) {
	job := x.(*Job)
	job.index = len(*h)
	*h = append(*h, job)
}

func (h *jobHeap) Pop() any {
	old := *h
	n := len(old)
	job := old[n-1]
	old[n-1] = nil
	job.index = -1
	*h = old[:n-1]
	return job
}

// PriorityQueue is a blocking, thread-safe priority queue of jobs with delayed visibility (NotBefore).
type PriorityQueue struct {
	mu     sync.Mutex
	cond   *sync.Cond
	items  jobHeap
	seq    uint64
	closed bool
	byID   map[string]*Job
}

// NewPriorityQueue creates an empty queue.
func NewPriorityQueue() *PriorityQueue {
	q := &PriorityQueue{byID: make(map[string]*Job)}
	q.cond = sync.NewCond(&q.mu)
	return q
}

// Push adds a job. A job with an ID that is already queued replaces the queued one's priority (dedupe).
func (q *PriorityQueue) Push(job *Job) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if existing, ok := q.byID[job.ID]; ok {
		if job.Priority < existing.Priority {
			existing.Priority = job.Priority
			heap.Fix(&q.items, existing.index)
		}
		return
	}
	q.seq++
	job.seq = q.seq
	if job.EnqueuedAt.IsZero() {
		job.EnqueuedAt = time.Now()
	}
	heap.Push(&q.items, job)
	q.byID[job.ID] = job
	q.cond.Signal()
}

// Pop blocks until a visible job is available or the queue is closed.
func (q *PriorityQueue) Pop() (*Job, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for {
		if q.closed {
			return nil, ErrQueueClosed
		}
		if len(q.items) > 0 {
			top := q.items[0]
			if wait := time.Until(top.NotBefore); wait > 0 {
				q.mu.Unlock()
				time.Sleep(minDuration(wait, 50*time.Millisecond))
				q.mu.Lock()
				continue
			}
			job := heap.Pop(&q.items).(*Job)
			delete(q.byID, job.ID)
			return job, nil
		}
		q.cond.Wait()
	}
}

// Len reports the number of queued jobs.
func (q *PriorityQueue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.items)
}

// Close wakes all waiters; subsequent Pops return ErrQueueClosed.
func (q *PriorityQueue) Close() {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	q.cond.Broadcast()
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}
