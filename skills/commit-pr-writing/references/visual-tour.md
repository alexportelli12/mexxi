# Visual Tour

One HTML page on the pull request's **Artifacts** tab that shows a reader who
will not open the diff what the change does and how it works. The description
answers "should I merge?"; the tour answers "what is this code?". Never repeat
the merge call, evidence or decisions there.

Write one for every github.com pull request, unless its title already explains
the change: a typo, a version bump, a one-place fix with no new behaviour.
Then skip it and say nothing.

## Choose The Picture First

Ask what the reader would get wrong from the description alone, and draw that.
The form follows the change:

| Change | Lead with |
| --- | --- |
| Behaviour or a rule | Before and after: the same input, both outcomes |
| Bug fix | The path from cause to symptom, and where the fix cuts it |
| New feature or flow | The steps from the trigger to the result, new parts marked |
| Architecture or refactor | The parts and who calls whom, before and after |
| API, schema or config | A table of what a caller sends and gets, with one real example |
| UI | Before and after screenshots of the same state, then what drives them |
| Performance | The measured numbers, before and after, with how they were measured |

## Shape

1. `<h1>` naming the outcome, and one `.lead` sentence for someone new to this
   code.
2. The main picture, readable without the text around it.
3. Two to five stops in the order the code runs. Each is a heading that states
   what this part does, a sentence or two on why, and usually one excerpt.
4. When it applies, one `.note` on the part most likely to be wrong or
   surprising.

`ibni` adds the map of changed files; do not write one. Aim for a three-minute
read: leave out tests, renames and plumbing unless they are the point. Use plain
words, and explain a project term the first time. Draw only what the final diff
does; an arrow for a call that does not exist is worse than no diagram.

## Write The Body

Write `tour.html` in `evidenceDir`: only what goes inside `<body>`. GitHub's
viewer runs no scripts, follows no links and loads nothing from other hosts;
`ibni` refuses all three. `<details>`, inline `<svg>` and CSS work.

- **Code:** `<pre data-lines="src/price.ts#L10-L24"></pre>`, left empty. `ibni`
  fills in those lines from the commit and marks the ones the pull request
  added. `data-at="before"` shows the old code. Never paste code by hand.
- **Images:** `<img src="after-cart-mobile.png" alt="Cart at 390px, discount applied">`,
  a file in `evidenceDir`, checked for private data like any published media.
- **Flow:** `.flow` holds two to five `.box` elements and draws the arrows. Mark
  each with `.new`, `.changed` or `.gone` and a `.tag` that says so in words.
- **Side by side:** `.pair` holds two elements, for screenshots, excerpts or
  panels.
- **Else:** a plain table, or inline SVG when the shape is not a line. SVG uses
  the page's colours, such as `var(--text)`, `var(--line)` and `var(--focus)`,
  so it reads in light and dark.

```html
<h1>Discounts can no longer make a price negative</h1>
<p class="lead">A discount larger than the price now gives a free item instead of a refund.</p>
<div class="flow">
  <div class="box"><strong>Cart</strong><small>€10 item, €15 off</small></div>
  <div class="box changed"><span class="tag">Changed</span><strong>applyDiscount</strong><small>stops at zero</small></div>
  <div class="box"><strong>Total</strong><small>€0, was −€5</small></div>
</div>
<h2>The price stops at zero</h2>
<p>Every total passes through this one function, so checkout and invoices agree.</p>
<pre data-lines="src/price.ts#L10-L24"></pre>
```

## Publish

1. `ibni publish-tour --session "<sessionId>" --dry-run true` writes the finished
   page to `previewPath`. With a browser to hand, look at it once at about
   1000px wide; fix anything cut off or overlapping.
2. After `ibni mark-pr`, run it without `--dry-run`. Then put the printed `url`
   in the description, as the skill's template shows.
3. After every later push, `ibni publish` asks for a fresh tour. Correct what the
   push made wrong, including line numbers, and publish again.

A tour that cannot be published never blocks delivery: retry once, then deliver
and say why in Evidence.
