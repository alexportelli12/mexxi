# Visual Tour

One page on the pull request's **Artifacts** tab that shows a reader who will not
open the diff what the change does and how it works. The description answers
"should I merge?"; the tour answers "what is this code?". Never repeat the merge
call, evidence or decisions there.

Write one for every github.com pull request, unless its title alone tells someone
new to the project what changed and why: a typo, a version bump. Then skip it
and say nothing. A small change whose reason is not obvious gets `changes` alone.

You write `tour.json`; `ibni publish-tour` draws the page. The reader meets it
from the outside in: the outcome, what differs, a map they can select parts of,
one part or step at a time, and code only when they ask for it.

## Find The Flow First

Before writing, answer: what sets this code off, what does it pass along, and
where does it end up? That is the map: **components** are who does the work,
**steps** are what one hands to the next. Then cut until it is easy to hold in
mind:

- **Five to seven components, four to six steps.** The tool refuses more than
  nine and eight. Merge parts the reader need not tell apart; a component is a
  responsibility, never automatically a file or a class.
- **One path.** Draw the main flow; for a bug fix, the path that used to fail, as it
  works now. Mention other branches in a component's `does`.
- **Several changes in one pull request:** map the one hardest to follow from the
  outside, not the longest, and say in `summary` which one it is. Give each of the
  others a row in `changes`. Never chain unrelated changes into one flow.
- **An upgrade or migration:** map how the code is now built or checked only if that
  changed too; otherwise use `changes` alone.
- **Two to four stages**, left to right in the direction the data moves, named for
  who owns them: `Browser`, `API`, `Database`. Put a component where most of its
  arrows run forwards.
- **Include unchanged neighbours** that the change makes no sense without, such
  as its caller or its store. Leave out everything else.

Skip `stages` and `steps` when nothing flows, such as a change to copy or styles,
and use `changes` or `screens` alone.

## The File

Write `tour.json` in `evidenceDir`. Text is plain, with `backticks` for code.

```json
{
  "title": "Discounts can no longer make a price negative",
  "summary": "A discount larger than the price now gives a free item, not a refund.",
  "changes": [
    { "what": "€15 off a €10 item", "before": "The shop owes €5", "after": "The item is free" }
  ],
  "stages": [
    { "name": "Browser", "components": [
      { "id": "cart", "name": "Cart", "role": "Shows the total",
        "does": "Lists the items and asks the server for one total.", "files": ["src/cart/"] }
    ] },
    { "name": "Server", "components": [
      { "id": "price", "name": "Price rule", "role": "Applies the discount",
        "does": "Turns a price and a discount into what the customer pays. Checkout and invoices both use it.",
        "change": "It stops at zero.",
        "files": ["src/price.ts"], "lines": ["before:src/price.ts#L10-L12", "src/price.ts#L10-L14"] }
    ] }
  ],
  "steps": [
    { "from": "cart", "to": "price", "carries": "€10 item, €15 off", "says": "The cart sends prices and discounts, never a total of its own." },
    { "from": "price", "to": "cart", "carries": "€0 to pay", "says": "The answer used to be −€5." }
  ],
  "watch": "Refunds already issued are not corrected."
}
```

- **`title`, `summary`:** the outcome, for someone new to this code.
- **`changes`:** two to four rows a user or caller would notice, or up to six when
  the pull request bundles separate changes. Real values beat descriptions.
- **`screens`:** for UI, up to three of `{ "caption", "before", "after" }`, each
  picture `{ "image": "after-cart-mobile.png", "alt": "Cart at 390px, free item" }`
  from `evidenceDir`, checked for private data like any published media. Leave
  out `before` for something new.
- **`files`:** what a component is made of; a folder ends in `/`. `ibni` uses it to
  label the component New, Changed, Removed or Unchanged and to count its
  lines. Leave it out only for something outside the repository. A folder's tests
  are listed apart, so they never swell the count. The label is about whole
  files: when a part is new inside an existing file, say so in `change`.
- **`does`, `change`:** what the part is for, whether or not it changed; then what
  this pull request did to it. Leave `change` out where the label says enough.
- **`carries`:** the thing handed over, as a noun, with a real example value
  where one fits: "Order #42, unpaid", not "calls the service".
- **`says`:** why the step happens or what could surprise, never the arrow in words.
- **`lines`:** up to two excerpts on a component or step, of at most 24 lines,
  where the code is the explanation. `before:` shows the old code. Most
  components need none.
- **`watch`:** the one thing most likely to be wrong or surprising, if any. It
  appears under "Watch out for". It is about the code, never a merge call.

Longest text, in characters: `title` 90, `summary` 240, `what` 60, `before` and
`after` 140, stage `name` 28, component `name` 30, `role` 40, `carries` 48, and 280
for `does`, `change`, `says` and `watch`. Every component needs at least one step.

Use plain words and explain a project term the first time. Leave out tests,
renames and plumbing; the page lists every changed file, and which are not on
the map. Draw only what the final diff does: a step that does not happen is worse
than no map.

## Publish

1. `ibni publish-tour --session "<sessionId>" --dry-run true` writes the finished
   page to `previewPath`. It refuses what is over a limit and says so: merge or cut,
   rather than squeezing words in.
2. Read the page as its reader, in a browser when one is to hand. Follow the
   steps without opening any code: do they alone explain the change?
3. After `ibni mark-pr`, run it without `--dry-run`. Then put the printed `url`
   in the description, as the skill's template shows.
4. After every later push, `ibni publish` asks for a fresh tour. Correct what the
   push made wrong, including line numbers, and publish again.

A tour that cannot be published never blocks delivery: retry once, then deliver
and say why in Evidence.
