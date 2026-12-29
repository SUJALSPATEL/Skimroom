// Package queue is a small in-memory job queue for a made-up worker service.
package queue

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// ErrClosed is returned when a job is added after Close.
var ErrClosed = errors.New("queue: closed")

const defaultAttempts = 3

// Job is one unit of work.
type Job struct {
	ID       string
	Payload  []byte
	Attempts int
	RunAfter time.Time
}

// Handler processes a job; an error schedules a retry.
type Handler func(ctx context.Context, job Job) error

// Queue runs jobs on a fixed number of workers.
type Queue struct {
	mu       sync.Mutex
	jobs     chan Job
	failed   []Job
	closed   bool
	workers  int
	attempts int
	handler  Handler
	log      *slog.Logger
}

// New creates a queue; call Run to start its workers.
func New(workers, size int, handler Handler, log *slog.Logger) (*Queue, error) {
	if workers < 1 {
		return nil, fmt.Errorf("queue: workers must be at least 1, got %d", workers)
	}
	if handler == nil {
		return nil, errors.New("queue: handler is required")
	}
	if log == nil {
		log = slog.Default()
	}
	return &Queue{
		jobs:     make(chan Job, size),
		workers:  workers,
		attempts: defaultAttempts,
		handler:  handler,
		log:      log,
	}, nil
}

// Add enqueues a job, waiting for space until the context ends.
func (q *Queue) Add(ctx context.Context, job Job) error {
	q.mu.Lock()
	closed := q.closed
	q.mu.Unlock()
	if closed {
		return ErrClosed
	}
	select {
	case q.jobs <- job:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("queue: add %s: %w", job.ID, ctx.Err())
	}
}

// Run blocks until the context ends and all workers have stopped.
func (q *Queue) Run(ctx context.Context) {
	var wg sync.WaitGroup
	for i := 0; i < q.workers; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case job, ok := <-q.jobs:
					if !ok {
						return
					}
					q.process(ctx, worker, job)
				}
			}
		}(i)
	}
	wg.Wait()
}

func (q *Queue) process(ctx context.Context, worker int, job Job) {
	if wait := time.Until(job.RunAfter); wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return
		}
	}
	job.Attempts++
	err := q.handler(ctx, job)
	if err == nil {
		q.log.Debug("job done", "id", job.ID, "worker", worker)
		return
	}
	if job.Attempts >= q.attempts {
		q.log.Error("job failed", "id", job.ID, "attempts", job.Attempts, "err", err)
		q.mu.Lock()
		q.failed = append(q.failed, job)
		q.mu.Unlock()
		return
	}
	job.RunAfter = time.Now().Add(time.Duration(job.Attempts) * time.Second)
	if err := q.Add(ctx, job); err != nil {
		q.log.Warn("retry dropped", "id", job.ID, "err", err)
	}
}

// Failed returns the jobs that used up their attempts.
func (q *Queue) Failed() []Job {
	q.mu.Lock()
	defer q.mu.Unlock()
	return append([]Job(nil), q.failed...)
}

// Close rejects new jobs; queued jobs are still processed.
func (q *Queue) Close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.closed {
		q.closed = true
		close(q.jobs)
	}
}
