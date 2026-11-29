// What a session writes, rendered for the web app: the markdown Claude Code uses comes out as the same HTML
// a pull request's description has, and nothing in the text can become markup of its own.
import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown } from "../lib/markdown.mjs";
import { webTranscript } from "../lib/web-api.mjs";

const FENCE = "\x60\x60\x60";

// Break caught: a session's reply shown as raw text, with its headings, lists, code and tables as symbols.
test("headings, emphasis, inline code, nested lists, task lists, quotes, tables and links render as HTML", () => {
  const html = renderMarkdown([
    "## Where the jobs page stands",
    "The list **works** and \x60createPaymentLink()\x60 is *in*.",
    "1. Move the call",
    "2. Add the empty state",
    "   - for a day with no jobs",
    "- [x] tests",
    "- [ ] docs",
    "> The bundle is over its warning.",
    "| Check | Now |",
    "| --- | ---: |",
    "| Verify | Green |",
    "See [the run](https://example.com/run) or https://example.com/x.",
  ].join("\n"));
  assert.match(html, /<h2>Where the jobs page stands<\/h2>/);
  assert.match(html, /<strong>works<\/strong> and <code>createPaymentLink\(\)<\/code> is <em>in<\/em>\./);
  assert.match(html, /<ol><li>Move the call<\/li><li>Add the empty state<ul><li>for a day with no jobs<\/li><\/ul><\/li><\/ol>/);
  assert.match(html, /<\/ol><ul><li class="md-task-list-item"><input type="checkbox" disabled checked> tests<\/li><li class="md-task-list-item"><input type="checkbox" disabled> docs<\/li><\/ul>/, "bullets after a numbered list start their own list");
  assert.match(html, /<blockquote><p>The bundle is over its warning\.<\/p><\/blockquote>/);
  assert.match(html, /<th align="right">Now<\/th>.*<td align="right">Green<\/td>/);
  assert.match(html, /<a href="https:\/\/example\.com\/run" target="_blank"[^>]*>the run<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/x"[^>]*>https:\/\/example\.com\/x<\/a>\./, "a bare link stops before the full stop");
});

// Break caught: the code block's file name lost, or its contents marked up (a * in code turning into emphasis).
test("a fenced code block keeps its text exactly and names the file its info string gives", () => {
  const html = renderMarkdown([FENCE + "ts src/jobs/viva.ts", "const total = a * b * c; // **not bold**", "if (x < 2) {}", FENCE].join("\n"));
  assert.equal(html, '<div class="md-highlight"><div class="md-highlight-source">src/jobs/viva.ts</div><pre><code>const total = a * b * c; // **not bold**\nif (x &lt; 2) {}</code></pre></div>');
  assert.doesNotMatch(renderMarkdown([FENCE + "bash", "ls", FENCE].join("\n")), /highlight-source/, "a language alone names no file");
});

// Break caught: emphasis or the bare-link pass reaching inside a URL (breaking its address) or nesting a link in a link.
test("a URL keeps its underscores and stars, and a link whose label is a URL stays one link", () => {
  assert.equal(renderMarkdown("visit https://x.com/_foo_/a*b*c now"), '<p>visit <a href="https://x.com/_foo_/a*b*c" target="_blank" rel="noopener noreferrer nofollow">https://x.com/_foo_/a*b*c</a> now</p>');
  assert.equal((renderMarkdown("[see https://a.com/x](https://b.com/y)").match(/<a /g) ?? []).length, 1);
  assert.match(renderMarkdown("[**bold** link](https://b.com/y)"), /<a href="https:\/\/b\.com\/y"[^>]*><strong>bold<\/strong> link<\/a>/);
});

// Break caught: markup in what a session prints (or what it read from a web page) reaching the page as HTML.
test("HTML and unsafe links in the text stay text", () => {
  const html = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1)) ![p](http://evil.example/p.png)');
  assert.doesNotMatch(html, /<script|<img|href="javascript/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("the transcript carries each agent message rendered beside its text", () => {
  const [entry] = webTranscript([{ seq: 1, kind: "assistant", data: { text: "**Done.**", at: "2026-11-28T10:00:00Z" } }]);
  assert.deepEqual(entry, { seq: 1, at: "2026-11-28T10:00:00Z", kind: "agent", text: "**Done.**", html: "<p><strong>Done.</strong></p>" });
});
