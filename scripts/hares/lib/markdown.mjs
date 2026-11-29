// Markdown to HTML for what a session writes and for a new issue's preview, so the web app shows them
// with the same prose component as a pull request's description (which GitHub renders). The common
// GitHub-flavoured subset Claude Code writes: headings, paragraphs, emphasis, inline code, fenced code
// (its info string may name a file: "ts src/app.ts"), lists, task lists, quotes, tables, rules and
// links. No dependency: every text is escaped first, and the result still goes through sanitizeHtml,
// so nothing here can let markup through.
import { sanitizeHtml } from "./html-sanitize.mjs";

const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Stands in for a code span while the rest of a line is marked up; a NUL can't come from the text, which is cleaned first.
const HOLD = "\x00";

const emphasis = (text) => text
  .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
  .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
  .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
  .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?![\w])/g, "$1<em>$2</em>")
  .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");

/**
 * Inline markup on already-escaped text. Code spans, images and links are held aside first, so neither emphasis nor
 * the bare-link pass can reach inside a URL or put a link inside a link.
 */
function inline(text) {
  const held = [];
  const hold = (html) => {
    held.push(html);
    return HOLD + (held.length - 1) + HOLD;
  };
  const out = emphasis(escape(text.replaceAll(HOLD, ""))
    .replace(/(\x60+)([^\x60]|[^\x60][\s\S]*?[^\x60])\1(?!\x60)/g, (_, _ticks, code) => hold("<code>" + code.trim() + "</code>"))
    .replace(/!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)/g, (_, alt, src) => hold('<img src="' + src + '" alt="' + alt + '">'))
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (_, label, href) => hold('<a href="' + href + '">' + emphasis(label) + "</a>"))
    .replace(/(^|[\s(])(https?:\/\/[^\s<)\x00]+[^\s<).,;:!?\x00])/g, (_, lead, href) => lead + hold('<a href="' + href + '">' + href + "</a>")));
  const restore = (html) => html.replace(new RegExp(HOLD + "(\\d+)" + HOLD, "g"), (_, index) => restore(held[Number(index)]));
  return restore(out);
}

const FENCE = /^ {0,3}(\x60{3,}|~{3,})\s*([^\x60]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));

function table(rows) {
  const align = cells(rows[1]).map((cell) => (/^:-+:$/.test(cell) ? "center" : /-:$/.test(cell) ? "right" : /^:-/.test(cell) ? "left" : null));
  const cell = (tag, text, index) => "<" + tag + (align[index] ? ' align="' + align[index] + '"' : "") + ">" + inline(text) + "</" + tag + ">";
  const head = "<thead><tr>" + cells(rows[0]).map((text, index) => cell("th", text, index)).join("") + "</tr></thead>";
  const body = rows.slice(2).map((row) => "<tr>" + cells(row).map((text, index) => cell("td", text, index)).join("") + "</tr>").join("");
  return "<table>" + head + (body ? "<tbody>" + body + "</tbody>" : "") + "</table>";
}

/** A list from its lines, nesting by indent. */
function list(lines) {
  const items = [];
  for (const line of lines) {
    const match = ITEM.exec(line);
    if (match) items.push({ indent: match[1].replace(/\t/g, "    ").length, ordered: !match[2], start: match[3], lines: [match[4]] });
    else if (items.length) items.at(-1).lines.push(line.trim());
  }
  // One list per run of items of one kind at the same depth: a bullet after a numbered item starts a new list.
  const build = (from, to, indent) => {
    let html = "";
    for (let index = from; index < to; ) {
      let end = index + 1;
      while (end < to && (items[end].indent > indent || items[end].ordered === items[index].ordered)) end += 1;
      html += buildOne(index, end, indent);
      index = end;
    }
    return html;
  };
  const buildOne = (from, to, indent) => {
    const ordered = items[from].ordered;
    const start = ordered && items[from].start !== "1" ? ' start="' + Number(items[from].start) + '"' : "";
    let html = ordered ? "<ol" + start + ">" : "<ul>";
    for (let index = from; index < to; ) {
      const item = items[index];
      let next = index + 1;
      while (next < to && items[next].indent > indent) next += 1;
      let text = item.lines.join(" ");
      const task = /^\[([ xX])\]\s+/.exec(text);
      if (task) text = text.slice(task[0].length);
      html += (task ? '<li class="task-list-item">' : "<li>") + (task ? '<input type="checkbox"' + (task[1] === " " ? "" : " checked") + "> " : "") + inline(text) + (next > index + 1 ? build(index + 1, next, items[index + 1].indent) : "") + "</li>";
      index = next;
    }
    return html + (ordered ? "</ol>" : "</ul>");
  };
  return items.length ? build(0, items.length, items[0].indent) : "";
}

function blocks(lines) {
  const out = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) out.push("<p>" + paragraph.map(inline).join("<br>") + "</p>");
    paragraph = [];
  };
  for (let index = 0; index < lines.length; ) {
    const line = lines[index];
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const close = new RegExp("^ {0,3}" + fence[1][0] + "{" + fence[1].length + ",}\\s*$");
      const body = [];
      index += 1;
      while (index < lines.length && !close.test(lines[index])) body.push(lines[index++]);
      index += 1;
      // "ts src/app.ts" or "src/app.ts": a word with a dot or a slash names the file the code is from.
      const words = fence[2].trim().split(/\s+/).filter(Boolean);
      const name = words.find((word) => /[./]/.test(word) && !/^\.+$/.test(word)) ?? "";
      // The sanitizer keeps GitHub's highlight classes, prefixed md-, so the app styles both renderers' code alike.
      const label = name ? '<div class="highlight-source">' + escape(name) + "</div>" : "";
      out.push('<div class="highlight">' + label + "<pre><code>" + escape(body.join("\n")) + "</code></pre></div>");
      continue;
    }
    if (!line.trim()) { flush(); index += 1; continue; }
    const heading = HEADING.exec(line);
    if (heading) { flush(); out.push("<h" + heading[1].length + ">" + inline(heading[2]) + "</h" + heading[1].length + ">"); index += 1; continue; }
    if (RULE.test(line)) { flush(); out.push("<hr>"); index += 1; continue; }
    if (line.includes("|") && TABLE_SEP.test(lines[index + 1] ?? "")) {
      flush();
      const rows = [line, lines[index + 1]];
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) rows.push(lines[index++]);
      out.push(table(rows));
      continue;
    }
    if (QUOTE.test(line)) {
      flush();
      const quoted = [];
      while (index < lines.length && QUOTE.test(lines[index])) quoted.push(QUOTE.exec(lines[index++])[1]);
      out.push("<blockquote>" + blocks(quoted) + "</blockquote>");
      continue;
    }
    if (ITEM.test(line)) {
      flush();
      const items = [];
      while (index < lines.length && (ITEM.test(lines[index]) || (lines[index].trim() && /^\s{2,}/.test(lines[index])))) items.push(lines[index++]);
      out.push(list(items));
      continue;
    }
    paragraph.push(line.trim());
    index += 1;
  }
  flush();
  return out.join("");
}

/** Sanitised HTML for a markdown text: the same allowlist as GitHub's own HTML goes through. */
export function renderMarkdown(text) {
  return sanitizeHtml(blocks(String(text ?? "").replace(/\r\n?/g, "\n").split("\n")));
}
