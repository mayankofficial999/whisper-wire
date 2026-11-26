/*
 * Small, safe markdown → HTML renderer.
 *
 * Received text comes from anything that can make sound near the mic, so treat it as hostile:
 *  - all text is HTML-escaped before any markup is added; no raw HTML passes through
 *  - links allow only http(s): and mailto:
 *  - images are never loaded (that would leak the viewer's IP); they render as links
 *
 * Supports: headings, paragraphs, line breaks, bold/italic/strike, inline code, fenced code,
 * blockquotes, nested lists, task lists, tables, horizontal rules, links and autolinks.
 *
 * Exposes window.Markdown = { render(text) → html, looksLikeMarkdown(text) → bool }.
 */
(function () {
  'use strict';

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function safeUrl(u) {
    // u is already HTML-escaped. Unescape to check the scheme, then hand back the escaped form.
    var raw = u.replace(/&amp;/g, '&').trim();
    if (/^(https?:|mailto:)/i.test(raw)) return u.trim();
    return null;
  }

  // ------------------------------------------------------------------ inline
  function inline(src) {
    var codes = [];
    // 1. Pull out code spans first so nothing inside them is formatted.
    var s = esc(src).replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, function (_, __, c) {
      codes.push('<code>' + c.trim() + '</code>');
      return '\u0000' + (codes.length - 1) + '\u0000';
    });
    // 2. Images → plain links (never fetch remote content).
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, function (m, alt, url) {
      var u = safeUrl(url);
      return u ? '<a href="' + u + '" target="_blank" rel="noopener noreferrer">🖼 ' + (alt || 'image') + '</a>' : m;
    });
    // 3. Links.
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, function (m, text, url) {
      var u = safeUrl(url);
      return u ? '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + text + '</a>' : m;
    });
    // 4. Bare URLs (skip ones already inside an href or link text).
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,:;!?)\]'"])/g, function (m, pre, url) {
      return pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
    });
    // 5. Emphasis.
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
         .replace(/__([^_\n]+?)__/g, '<strong>$1</strong>')
         .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<em>$2</em>')
         .replace(/(^|[^_\w])_([^_\s][^_\n]*?)_(?!\w)/g, '$1<em>$2</em>')
         .replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
    // 6. Put code spans back.
    return s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return codes[+i]; });
  }

  // ------------------------------------------------------------------ blocks
  var RE = {
    fence: /^\s*(```|~~~)\s*([\w+-]*)\s*$/,
    heading: /^(#{1,6})\s+(.*?)\s*#*\s*$/,
    hr: /^\s*([-*_])(\s*\1){2,}\s*$/,
    quote: /^\s*>\s?(.*)$/,
    item: /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/,
    tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
  };

  function splitRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) { return c.trim(); });
  }

  function renderList(lines) {
    // lines: [{indent, ordered, text}]. Builds nested lists from indentation.
    var html = '', stack = [];
    lines.forEach(function (it) {
      while (stack.length && it.indent < stack[stack.length - 1].indent) {
        html += '</li></' + stack.pop().tag + '>';
      }
      var top = stack[stack.length - 1];
      if (!top || it.indent > top.indent) {
        var tag = it.ordered ? 'ol' : 'ul';
        stack.push({ indent: it.indent, tag: tag });
        html += '<' + tag + '>';
      } else {
        html += '</li>';
      }
      var task = /^\[([ xX])\]\s+(.*)$/.exec(it.text);
      if (task) {
        html += '<li class="task"><input type="checkbox" disabled' + (task[1] !== ' ' ? ' checked' : '') + '> ' + inline(task[2]);
      } else {
        html += '<li>' + inline(it.text);
      }
    });
    while (stack.length) html += '</li></' + stack.pop().tag + '>';
    return html;
  }

  function render(text) {
    var lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    var out = [], i = 0, m;
    while (i < lines.length) {
      var line = lines[i];

      if (!line.trim()) { i++; continue; }

      if ((m = RE.fence.exec(line))) {
        var fence = m[1], body = [];
        i++;
        while (i < lines.length && lines[i].trim() !== fence) body.push(lines[i++]);
        i++; // closing fence (or end of text)
        out.push('<pre><code>' + esc(body.join('\n')) + '</code></pre>');
        continue;
      }

      if ((m = RE.heading.exec(line))) {
        var n = m[1].length;
        out.push('<h' + n + '>' + inline(m[2]) + '</h' + n + '>');
        i++; continue;
      }

      if (RE.hr.test(line)) { out.push('<hr>'); i++; continue; }

      if (RE.quote.test(line)) {
        var q = [];
        while (i < lines.length && (m = RE.quote.exec(lines[i]))) { q.push(m[1]); i++; }
        out.push('<blockquote>' + render(q.join('\n')) + '</blockquote>');
        continue;
      }

      if (line.indexOf('|') !== -1 && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
        var head = splitRow(line), rows = [];
        i += 2;
        while (i < lines.length && lines[i].indexOf('|') !== -1 && lines[i].trim()) rows.push(splitRow(lines[i++]));
        out.push('<table><thead><tr>' + head.map(function (c) { return '<th>' + inline(c) + '</th>'; }).join('') +
          '</tr></thead><tbody>' + rows.map(function (r) {
            return '<tr>' + head.map(function (_, k) { return '<td>' + inline(r[k] || '') + '</td>'; }).join('') + '</tr>';
          }).join('') + '</tbody></table>');
        continue;
      }

      if (RE.item.test(line)) {
        var items = [];
        while (i < lines.length && (m = RE.item.exec(lines[i]))) {
          items.push({ indent: m[1].replace(/\t/g, '    ').length, ordered: /\d/.test(m[2]), text: m[3] });
          i++;
          // Continuation lines (indented, not a new item) join the previous item.
          while (i < lines.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !RE.item.test(lines[i])) {
            items[items.length - 1].text += ' ' + lines[i++].trim();
          }
        }
        out.push(renderList(items));
        continue;
      }

      // Paragraph: runs until a blank line or the start of another block. Line breaks are kept.
      var para = [];
      while (i < lines.length && lines[i].trim() &&
             !RE.fence.test(lines[i]) && !RE.heading.test(lines[i]) && !RE.quote.test(lines[i]) &&
             !RE.item.test(lines[i]) && !RE.hr.test(lines[i])) {
        para.push(inline(lines[i++]));
      }
      out.push('<p>' + para.join('<br>') + '</p>');
    }
    return out.join('\n');
  }

  // Heuristic: does this text use markdown structure? If not, show it as plain text.
  function looksLikeMarkdown(text) {
    return /^\s{0,3}#{1,6}\s+\S|^\s*[-*+]\s+\S|^\s*\d+[.)]\s+\S|^\s*```|^\s*>\s|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|^\s*\|.+\|\s*$|`[^`\n]+`|^\s*([-*_])(\s*\1){2,}\s*$/m.test(text);
  }

  window.Markdown = { render: render, looksLikeMarkdown: looksLikeMarkdown, escape: esc };
})();
