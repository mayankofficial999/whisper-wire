// Markdown renderer tests, including hostile input (received text is untrusted). Run: npm test
const path = require('path');
global.window = global;
require(path.join(__dirname, '..', 'public', 'markdown.js'));
const { render, looksLikeMarkdown } = global.Markdown;

let pass = 0, total = 0;
const check = (name, ok, got) => { total++; if (ok) pass++; else console.log('FAIL ' + name + '\n     ' + got); };
const has = (md, frag, name) => { const h = render(md); check(name || md, h.includes(frag), h); };
const lacks = (md, re, name) => { const h = render(md); check(name, !re.test(h), h); };

// Structure
has('# Title', '<h1>Title</h1>');
has('### Sub ###', '<h3>Sub</h3>');
has('**b** and *i* and ~~s~~', '<strong>b</strong> and <em>i</em> and <del>s</del>');
has('use `a < b`', '<code>a &lt; b</code>');
has('```\n<b>x</b>\n```', '<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>');
has('> quote', '<blockquote><p>quote</p></blockquote>');
has('- a\n- b', '<ul><li>a</li><li>b</li></ul>');
has('1. a\n2. b', '<ol><li>a</li><li>b</li></ol>');
has('- a\n  - nested\n- b', '<ul><li>a<ul><li>nested</li></ul></li><li>b</li></ul>');
has('- [x] done\n- [ ] todo', '<input type="checkbox" disabled checked> done');
has('| a | b |\n|---|---|\n| 1 | 2 |', '<td>1</td><td>2</td>');
has('---', '<hr>');
has('line one\nline two', 'line one<br>line two');
has('[site](https://example.com)', '<a href="https://example.com" target="_blank" rel="noopener noreferrer">site</a>');
has('see https://example.com/a_b_c.', '<a href="https://example.com/a_b_c"');
has('snake_case_word stays', 'snake_case_word stays');

// Hostile input
lacks('<script>alert(1)</script>', /<script/i, 'raw <script> is escaped');
lacks('<img src=x onerror=alert(1)>', /<img/i, 'raw <img> is escaped');
lacks('[x](javascript:alert(1))', /href="javascript/i, 'javascript: link is dropped');
lacks('[x](JaVaScRiPt:alert(1))', /href=/i, 'mixed-case javascript: link is dropped');
lacks('[x](data:text/html,<script>)', /href="data/i, 'data: link is dropped');
lacks('![t](https://tracker.example/p.gif)', /<img/i, 'images are never loaded');
lacks('[x](https://a.com" onmouseover="alert(1))', /onmouseover="/i, 'quotes cannot break out of href');
lacks('`<svg onload=alert(1)>`', /<svg/i, 'html inside code is escaped');
lacks('**<b onclick=x>**', /<b /i, 'html inside bold is escaped');

// Detection
check('plain text is not markdown', !looksLikeMarkdown('just a token: aB3x9Kq2'), '');
check('sentence with a hyphen is not markdown', !looksLikeMarkdown('well-known re-entry'), '');
check('heading is markdown', looksLikeMarkdown('# hi'), '');
check('list is markdown', looksLikeMarkdown('- one\n- two'), '');
check('fence is markdown', looksLikeMarkdown('```\nx\n```'), '');

console.log(`markdown: ${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
