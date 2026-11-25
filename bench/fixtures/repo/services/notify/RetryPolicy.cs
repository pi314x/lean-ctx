using System;
using System.Threading;
using System.Threading.Tasks;

namespace Shipyard.Notify
{
    /// <summary>Retries transient send failures with capped exponential backoff and a circuit breaker.</summary>
    public class RetryPolicy
    {
        private readonly int _maxAttempts;
        private readonly TimeSpan _baseDelay;
        private readonly TimeSpan _maxDelay;
        private int _consecutiveFailures;
        private DateTimeOffset _openUntil = DateTimeOffset.MinValue;

        public int BreakerThreshold { get; init; } = 10;
        public TimeSpan BreakerCooldown { get; init; } = TimeSpan.FromSeconds(30);

        public RetryPolicy(int maxAttempts = 4, TimeSpan? baseDelay = null, TimeSpan? maxDelay = null)
        {
            if (maxAttempts < 1) throw new ArgumentOutOfRangeException(nameof(maxAttempts));
            _maxAttempts = maxAttempts;
            _baseDelay = baseDelay ?? TimeSpan.FromMilliseconds(200);
            _maxDelay = maxDelay ?? TimeSpan.FromSeconds(5);
        }

        public bool IsOpen => DateTimeOffset.UtcNow < _openUntil;

        public TimeSpan DelayFor(int attempt)
        {
            var ms = Math.Min(_maxDelay.TotalMilliseconds, _baseDelay.TotalMilliseconds * Math.Pow(2, attempt - 1));
            return TimeSpan.FromMilliseconds(ms);
        }

        /// <summary>Runs the action; opens the breaker after BreakerThreshold consecutive failures.</summary>
        public async Task ExecuteAsync(Func<CancellationToken, Task> action, CancellationToken cancellationToken)
        {
            if (IsOpen) throw new InvalidOperationException("circuit open: sender is failing, try later");
            for (var attempt = 1; ; attempt++)
            {
                try
                {
                    await action(cancellationToken);
                    Interlocked.Exchange(ref _consecutiveFailures, 0);
                    return;
                }
                catch (Exception) when (attempt < _maxAttempts && !cancellationToken.IsCancellationRequested)
                {
                    await Task.Delay(DelayFor(attempt), cancellationToken);
                }
                catch
                {
                    if (Interlocked.Increment(ref _consecutiveFailures) >= BreakerThreshold)
                    {
                        _openUntil = DateTimeOffset.UtcNow + BreakerCooldown;
                    }
                    throw;
                }
            }
        }
    }
}
