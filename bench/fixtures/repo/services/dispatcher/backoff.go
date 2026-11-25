package dispatcher

import (
	"math"
	"math/rand"
	"time"
)

// Backoff computes retry delays: Base * Factor^(attempt-1), capped at Max, with optional decorrelated jitter.
type Backoff struct {
	Base   time.Duration
	Max    time.Duration
	Factor float64
	Jitter bool
	rand   *rand.Rand
}

// DefaultBackoff is used when a pool is configured without one.
var DefaultBackoff = Backoff{Base: 200 * time.Millisecond, Max: 30 * time.Second, Factor: 2, Jitter: true}

// Delay returns the wait before the given attempt (1-based).
func (b Backoff) Delay(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	factor := b.Factor
	if factor <= 1 {
		factor = 2
	}
	raw := float64(b.Base) * math.Pow(factor, float64(attempt-1))
	if max := float64(b.Max); b.Max > 0 && raw > max {
		raw = max
	}
	if b.Jitter {
		r := b.rand
		if r == nil {
			r = rand.New(rand.NewSource(time.Now().UnixNano()))
		}
		raw = raw/2 + r.Float64()*raw/2
	}
	return time.Duration(raw)
}
