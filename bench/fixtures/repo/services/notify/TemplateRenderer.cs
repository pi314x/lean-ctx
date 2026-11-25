using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;

namespace Shipyard.Notify
{
    /// <summary>Renders "{{name}}" placeholders. The first line of a template is the subject.</summary>
    public class TemplateRenderer
    {
        private static readonly Regex Placeholder = new(@"\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}", RegexOptions.Compiled);
        private readonly IReadOnlyDictionary<string, string> _templates;

        public TemplateRenderer(IReadOnlyDictionary<string, string> templates)
        {
            _templates = templates;
        }

        public (string Subject, string Body) Render(string templateName, IReadOnlyDictionary<string, string> data)
        {
            if (!_templates.TryGetValue(templateName, out var template))
            {
                throw new KeyNotFoundException($"unknown template {templateName}");
            }
            var rendered = Placeholder.Replace(template, match =>
            {
                var key = match.Groups[1].Value;
                return data.TryGetValue(key, out var value) ? Escape(value) : throw new KeyNotFoundException($"template {templateName} needs {key}");
            });
            var newline = rendered.IndexOf('\n');
            return newline < 0 ? (rendered, string.Empty) : (rendered[..newline].Trim(), rendered[(newline + 1)..]);
        }

        /// <summary>HTML-escapes values so customer-provided text cannot inject markup into e-mails.</summary>
        public static string Escape(string value)
        {
            var sb = new StringBuilder(value.Length);
            foreach (var c in value)
            {
                sb.Append(c switch
                {
                    '<' => "&lt;",
                    '>' => "&gt;",
                    '&' => "&amp;",
                    '"' => "&quot;",
                    '\'' => "&#39;",
                    _ => c.ToString()
                });
            }
            return sb.ToString();
        }
    }
}
