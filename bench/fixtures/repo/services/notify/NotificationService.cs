using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace Shipyard.Notify
{
    public enum Channel
    {
        Email,
        Sms,
        Push
    }

    public sealed record Notification(string Id, string RecipientId, Channel Channel, string Template, IReadOnlyDictionary<string, string> Data);

    public interface ISender
    {
        Channel Channel { get; }
        Task SendAsync(string recipient, string subject, string body, CancellationToken cancellationToken);
    }

    public interface IRecipientDirectory
    {
        Task<string?> AddressForAsync(string recipientId, Channel channel, CancellationToken cancellationToken);
        Task<bool> HasOptedOutAsync(string recipientId, Channel channel, CancellationToken cancellationToken);
    }

    /// <summary>
    /// Sends notifications through the right channel, renders templates, honours opt-outs and
    /// suppresses duplicates within a window.
    /// </summary>
    public class NotificationService
    {
        private readonly IReadOnlyDictionary<Channel, ISender> _senders;
        private readonly IRecipientDirectory _directory;
        private readonly TemplateRenderer _renderer;
        private readonly RetryPolicy _retry;
        private readonly ConcurrentDictionary<string, DateTimeOffset> _recent = new();
        private readonly TimeSpan _dedupeWindow;

        public int Sent { get; private set; }
        public int Suppressed { get; private set; }

        public NotificationService(IEnumerable<ISender> senders, IRecipientDirectory directory, TemplateRenderer renderer, RetryPolicy retry, TimeSpan? dedupeWindow = null)
        {
            _senders = senders.ToDictionary(s => s.Channel);
            _directory = directory;
            _renderer = renderer;
            _retry = retry;
            _dedupeWindow = dedupeWindow ?? TimeSpan.FromMinutes(10);
        }

        /// <summary>Sends one notification. Returns false when it was suppressed (opt-out, duplicate, no address).</summary>
        public async Task<bool> SendAsync(Notification notification, CancellationToken cancellationToken = default)
        {
            if (IsDuplicate(notification))
            {
                Suppressed++;
                return false;
            }
            if (await _directory.HasOptedOutAsync(notification.RecipientId, notification.Channel, cancellationToken))
            {
                Suppressed++;
                return false;
            }
            var address = await _directory.AddressForAsync(notification.RecipientId, notification.Channel, cancellationToken);
            if (string.IsNullOrWhiteSpace(address))
            {
                Suppressed++;
                return false;
            }
            if (!_senders.TryGetValue(notification.Channel, out var sender))
            {
                throw new InvalidOperationException($"no sender registered for {notification.Channel}");
            }
            var (subject, body) = _renderer.Render(notification.Template, notification.Data);
            await _retry.ExecuteAsync(ct => sender.SendAsync(address, subject, body, ct), cancellationToken);
            Sent++;
            return true;
        }

        /// <summary>Same recipient, template and data within the window counts as a duplicate.</summary>
        private bool IsDuplicate(Notification notification)
        {
            var key = $"{notification.RecipientId}|{notification.Channel}|{notification.Template}|{string.Join(",", notification.Data.OrderBy(p => p.Key).Select(p => p.Key + "=" + p.Value))}";
            var now = DateTimeOffset.UtcNow;
            if (_recent.TryGetValue(key, out var last) && now - last < _dedupeWindow)
            {
                return true;
            }
            _recent[key] = now;
            return false;
        }

        /// <summary>Sends many notifications with bounded parallelism.</summary>
        public async Task<int> SendBatchAsync(IEnumerable<Notification> notifications, int maxParallel, CancellationToken cancellationToken = default)
        {
            using var gate = new SemaphoreSlim(maxParallel);
            var tasks = notifications.Select(async n =>
            {
                await gate.WaitAsync(cancellationToken);
                try
                {
                    return await SendAsync(n, cancellationToken) ? 1 : 0;
                }
                finally
                {
                    gate.Release();
                }
            });
            var results = await Task.WhenAll(tasks);
            return results.Sum();
        }
    }
}
