// The web app in a real browser against the demo server (demo-server.mjs): every screen of the design,
// in dark and light, on a phone and on a desktop, plus the flows that must not go wrong. Needs the app
// built (npm --prefix scripts/hares/web run build) and Playwright's Chromium (npx playwright install
// chromium; HARES_CHROMIUM names another Chrome to use); without a browser every test is skipped with
// that reason, except under CI, where they must run. HARES_SHOTS=<folder> saves a screenshot of every
// screen at 390 and 1440 pixels. Everything it starts is stopped when the file ends.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { browserSkipReason, startHarness } from "./web-harness.mjs";

const webPackage = fileURLToPath(new URL("../web/package.json", import.meta.url));
const dist = fileURLToPath(new URL("../web/dist/web/browser/index.html", import.meta.url));
const requireFromWeb = createRequire(webPackage);
const { chromium } = requireFromWeb("playwright-core");
const { AxeBuilder } = requireFromWeb("@axe-core/playwright");

// verify always builds the app first (hares-e2e depends on hares-web), so a missing build means the file
// was run by hand too early: say so loudly rather than skip.
assert.ok(existsSync(dist), "Build the web app first: npm --prefix scripts/hares/web run build");

let browser = null;
let launchError = null;
try {
  browser = await chromium.launch(process.env.HARES_CHROMIUM ? { executablePath: process.env.HARES_CHROMIUM } : {});
} catch (error) {
  launchError = error;
}
const skip = browserSkipReason({ launchError });
if (launchError && !skip) throw launchError;
// Every test below goes through `e2e`, so without a browser the whole file reports as skipped, with the reason.
const e2e = skip ? (name, fn) => test(name, { skip }, fn) : test;
const demo = skip ? null : await startHarness();
if (!skip) {
  test.after(async () => {
    await browser.close();
    await demo.close();
  });
}
const shots = process.env.HARES_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const THATS_FAIR = ID(1);
const JEV = ID(2);
const VERIFIKA = ID(3);

async function scenario(name) {
  const response = await fetch(`${demo.url}/__demo/scenario`, { method: "POST", body: JSON.stringify({ name }) });
  assert.equal(response.status, 200);
  demo.calls.length = 0;
}

/** Opens a path in a fresh browser context. Console errors and page errors are collected, and fail the test that opened it. */
async function open(path_, { width = 390, height = 844, colorScheme = "dark", reducedMotion = "no-preference", expected = /^$/ } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion, serviceWorkers: "block" });
  const page = await context.newPage();
  const problems = [];
  page.on("console", (message) => { if (message.type() === "error" && !expected.test(message.text())) problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(`${demo.url}${path_}`);
  await page.locator("#main").waitFor();
  return { page, problems, close: async () => { await context.close(); assert.deepEqual(problems, [], `console errors on ${path_}`); } };
}

// Every screen of the design, with the scenario that shows it.
const SCREENS = [
  ["waiting", "/", "Now, waiting"],
  ["queue", "/", "Now, three questions"],
  ["clear", "/", "Now, nothing waiting"],
  ["offline", "/", "Now, offline"],
  ["waiting", `/s/${THATS_FAIR}`, "Session, with a question"],
  ["permission", `/s/${JEV}`, "Session, with a permission"],
  ["clear", `/s/${VERIFIKA}`, "Session, finished"],
  ["waiting", `/s/${THATS_FAIR}/terminal`, "Terminal"],
  ["waiting", "/start", "Start, prompt"],
  ["waiting", "/start?command=lesti", "Start, command"],
  ["waiting", "/start?issue=152&repo=thats-fair", "Start, issue"],
  ["waiting", "/start?pr=148&repo=thats-fair", "Start, pull request"],
  ["waiting", "/settings", "Settings"],
  ["waiting", "/settings/notifications", "Notifications"],
  ["waiting", "/activity", "Activity"],
  // The GitHub screens must be styled under the real CSP (style-src 'self'): component styles injected as <style>
  // elements are refused, and the page then renders as bare HTML.
  ["waiting", "/prs", "Pull requests"],
  ["waiting", "/prs/eduline-ai-shop/231", "Pull request"],
  ["waiting", "/prs/eduline-ai-shop/231?view=review", "Pull request, review"],
  ["waiting", "/issues", "Issues"],
  ["waiting", "/issues/thats-fair/146", "Issue"],
  ["waiting", "/issues/new", "New issue"],
  ["waiting", "/ci", "CI"],
];
const GITHUB_ROUTE = /^\/(?:prs|issues|ci)/;
/** Taps are ignored for half a second after the cards move, so a test waits as a person must. */
const settle = (page) => page.waitForTimeout(650);
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");

for (const [name, route, title] of SCREENS) {
  for (const colorScheme of ["dark", "light"]) {
    for (const width of [390, 1440]) {
      e2e(`${title} at ${width} pixels in ${colorScheme} has no all-caps, no middle dot, no small target, one raised surface and no accessibility violation`, async () => {
        await scenario(name);
        const { page, close } = await open(route, { width, height: width > 800 ? 900 : 844, colorScheme });
        await page.waitForLoadState("networkidle");
        const styled = GITHUB_ROUTE.test(route) ? await page.evaluate(() => {
          const page_ = document.querySelector(".gh-page");
          const chip = [...document.querySelectorAll(".gh-chip, .gh-btn")].find((el) => el.getBoundingClientRect().height > 0);
          const row = document.querySelector("hares-prs-page .row");
          return {
            hasPage: !!page_,
            maxWidth: page_ && getComputedStyle(page_).maxWidth,
            chipHeight: chip && chip.getBoundingClientRect().height,
            rowBorder: row && getComputedStyle(row).borderBottomWidth,
            styleElements: document.querySelectorAll("style").length,
            styleAttributes: document.querySelectorAll("[style]").length,
          };
        }) : null;
        if (styled) {
          assert.equal(styled.hasPage, true, "the GitHub page rendered");
          assert.equal(styled.maxWidth, "1280px", "the page's own stylesheet applied");
          assert.ok(styled.chipHeight >= (width < 800 ? 43.5 : 36), `a chip or button is ${styled.chipHeight}px tall`);
          if (route === "/prs") assert.equal(styled.rowBorder, "1px", "the pull request list has its row dividers");
          assert.equal(styled.styleElements, 0, "no <style> element is injected, the CSP refuses them");
          assert.equal(styled.styleAttributes, 0, "no inline style attribute is set, the CSP refuses it");
        }
        const found = await page.evaluate(() => {
          const visible = (el) => { const box = el.getBoundingClientRect(); const style = getComputedStyle(el); return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && !el.closest("[hidden], dialog:not([open])"); };
          const all = [...document.querySelectorAll("body *")].filter(visible);
          const small = [...document.querySelectorAll("a[href], button, input, textarea, select, [role=switch], [role=radio], [role=tab], [role=checkbox]")]
            .filter(visible).filter((el) => !el.matches(".sr-only, .sr-only *") && !el.closest(".sr-only"))
            .map((el) => ({ el, box: el.getBoundingClientRect() })).filter(({ box }) => Math.min(box.width, box.height) < (innerWidth < 800 ? 43.5 : 24))
            .map(({ el, box }) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30)}" ${Math.round(box.width)}x${Math.round(box.height)}`);
          return {
            caps: all.filter((el) => getComputedStyle(el).textTransform === "uppercase").map((el) => el.tagName),
            dots: document.body.innerText.includes("·"),
            small,
            raised: document.querySelectorAll("[data-raised]").length,
            fonts: [...new Set(all.map((el) => getComputedStyle(el).fontFamily.split(",")[0].replace(/["']/g, "")))],
          };
        });
        assert.deepEqual(found.caps, [], "no element is set in capitals");
        assert.equal(found.dots, false, "no middle dot");
        assert.deepEqual(found.small, [], "every target is at least 44 pixels on a phone, and 24 with a mouse");
        assert.ok(found.raised <= 1, `${found.raised} raised surfaces`);
        // While atlas can't be seen the design shows the list at half strength on purpose: it may be out of date.
        const axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]);
        if (name === "offline") axe.exclude("hares-session-row");
        const violations = (await axe.analyze()).violations;
        assert.deepEqual(violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`), []);
        if (shots) await page.screenshot({ path: path.join(shots, `${slug(title)}-${width}-${colorScheme}.png`), fullPage: width < 800 });
        await close();
      });
    }
  }
}

e2e("the desktop header's links are each 44 pixels wide and tall, including CI with the red-main dot, and each has an accessible name", async () => {
  await scenario("waiting"); // main is red here, so the CI link carries its dot
  const { page, close } = await open("/", { width: 1440, height: 900 });
  await page.getByRole("link", { name: /^CI/ }).waitFor();
  const links = await page.evaluate(() => [...document.querySelectorAll("header a")].map((el) => {
    const box = el.getBoundingClientRect();
    return { name: (el.getAttribute("aria-label") || el.textContent || "").trim(), width: Math.round(box.width), height: Math.round(box.height) };
  }));
  assert.ok(links.some((link) => /^CI/.test(link.name) && /main is red/.test(link.name)), "the CI link shows it is red");
  assert.deepEqual(links.filter((link) => !link.name || link.width < 44 || link.height < 44), []);
  await close();
});

// Break caught: the pull request count on the phone's bottom bar or the desktop header breaks its digits onto two
// lines, gets cut off by a fixed circle or an inherited line height, or grows past three characters.
e2e("the pull request count badge shows 1, 10 and 99+ on one line, uncut, on the phone's bottom bar and the desktop header", async () => {
  await scenario("waiting");
  const seen = [];
  for (const count of [1, 10, 100]) {
    for (const width of [390, 1440]) {
      const { page, close } = await open("/prs", { width, height: width > 800 ? 900 : 844 });
      await page.route(/\/api\/prs$/, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const toReview = body.prs.find((pr) => pr.groups.includes("review"));
        await route.fulfill({ response, json: { ...body, prs: Array.from({ length: count }, (_, i) => ({ ...toReview, number: 1000 + i })) } });
      });
      await page.reload();
      const badge = page.locator(`${width > 800 ? "header" : "nav"} a[href="/prs"] :has(> .sr-only)`);
      await badge.getByText(`${count} to review`).waitFor({ timeout: 5000 });
      seen.push(await badge.evaluate((el, width_) => {
        const box = el.getBoundingClientRect();
        const digits = el.querySelector("[aria-hidden]");
        const range = document.createRange();
        range.selectNodeContents(digits);
        const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
        const uncut = el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight;
        return `${width_}: "${digits.textContent}" ${lines} line${uncut ? "" : " cut"}${box.width >= box.height ? "" : " narrower than tall"}`;
      }, width));
      await close();
    }
  }
  assert.deepEqual(seen, ['390: "1" 1 line', '1440: "1" 1 line', '390: "10" 1 line', '1440: "10" 1 line', '390: "99+" 1 line', '1440: "99+" 1 line']);
});

e2e("on a desktop the pull request puts description and conversation in the main column, and merge, checks, readiness and files in a right rail", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs/eduline-ai-shop/231", { width: 1440, height: 900 });
  await page.getByRole("heading", { name: "Checks" }).waitFor();
  const layout = await page.evaluate(() => {
    const visible = (el) => { const box = el.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
    const main = document.querySelector("hares-pr-detail-page .main");
    const rail = document.querySelector("hares-pr-detail-page .aside");
    const mainBox = main.getBoundingClientRect();
    const railBox = rail.getBoundingClientRect();
    const names = (el, selector) => [...el.querySelectorAll(selector)].filter(visible).map((node) => node.textContent.trim());
    return {
      railIsRight: railBox.left >= mainBox.right, railWidth: Math.round(railBox.width), topGap: Math.abs(railBox.top - mainBox.top),
      mainHeadings: names(main, "h2"), railHeadings: names(rail, "h2"), railButtons: names(rail, "button"),
    };
  });
  assert.equal(layout.railIsRight, true, "the rail sits to the right of the main column");
  assert.ok(layout.railWidth >= 300 && layout.railWidth <= 340, `the rail is ${layout.railWidth}px wide`);
  assert.ok(layout.topGap <= 2, "the rail starts level with the description");
  assert.deepEqual(layout.railHeadings, ["Checks", "Merge readiness", "Files"]);
  assert.ok(layout.railButtons.includes("Squash and merge"), "merge is in the rail");
  assert.ok(layout.mainHeadings.includes("What this does") && layout.mainHeadings.includes("Comments"), `the main column holds the description and the conversation: ${layout.mainHeadings}`);
  assert.equal(layout.mainHeadings.includes("Checks") || layout.mainHeadings.includes("Files"), false, "checks and files are not in the main column");
  await close();
});

e2e("on a desktop the pull request's Review button opens the same three-choice sheet as the phone, and there is no lone Request changes button", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs/eduline-ai-shop/231", { width: 1440, height: 900 });
  const rail = page.locator("hares-pr-detail-page .aside");
  await rail.getByRole("button", { name: "Review", exact: true }).waitFor();
  await settle(page); // taps right after load are dropped on purpose
  assert.equal(await rail.getByRole("button", { name: "Request changes" }).count(), 0, "Request changes is a choice in the sheet, not a button of its own");
  await rail.getByRole("button", { name: "Review", exact: true }).click();
  const sheet = page.locator("dialog[open]");
  await sheet.waitFor();
  const choices = await sheet.getByRole("radio").allTextContents();
  assert.deepEqual(choices.map((choice) => choice.trim()), ["Comment", "Request changes", "Approve"]);
  await sheet.getByRole("radio", { name: "Request changes" }).click();
  // Ticked once the choice lands; waits rather than reading once, and times out if it never does.
  await sheet.getByRole("checkbox", { name: /Start a session/, checked: true }).waitFor({ timeout: 5000 });
  await close();
});

e2e("the Comments tab counts review threads and general comments together and lists them by time, and the unresolved count agrees with the open threads", async () => {
  await scenario("waiting");
  const jev = await open("/prs/eduline-ai-shop/231");
  const tab = jev.page.getByRole("tab", { name: /^Comments/ });
  await tab.waitFor();
  await settle(jev.page);
  assert.equal((await tab.textContent()).replace(/\s+/g, " ").trim(), "Comments, 3", "one thread and two general comments");
  await tab.click();
  await jev.page.locator("#panel-comments .threads > *").nth(2).waitFor({ timeout: 5000 });
  const order = await jev.page.locator("#panel-comments .threads > *").allTextContents();
  assert.equal(order.length, 3);
  assert.match(order[0], /view-picker\.ts, line 84/, "the thread's first comment is a day old, so it comes first");
  assert.match(order[1], /Shadow mode is on/, "then the general comment from two hours ago");
  assert.match(order[2], /service requests/, "then the general comment from 40 minutes ago");
  await jev.close();

  const dupes = await open("/prs/thats-fair/148");
  const dupesTab = dupes.page.getByRole("tab", { name: /^Comments/ });
  await dupesTab.waitFor();
  await settle(dupes.page);
  assert.equal((await dupesTab.textContent()).replace(/\s+/g, " ").trim(), "Comments, 3");
  assert.match(await dupes.page.locator(".status").textContent(), /2 comments to address/);
  await dupesTab.click();
  await dupes.page.locator("#panel-comments").getByRole("button", { name: /^Reply/ }).nth(1).waitFor({ timeout: 5000 });
  const middle = await dupes.page.locator("#panel-comments .threads > *").nth(1).textContent();
  assert.match(middle, /keep the check cheap/, "a general comment sits between the two threads by time");
  assert.equal(await dupes.page.locator("#panel-comments").getByRole("button", { name: /^Reply/ }).count(), 2, "two threads are still open");
  await dupes.close();

  const list = await open("/prs", { width: 1440, height: 900 });
  await list.page.locator("hares-prs-page .row").first().waitFor();
  assert.match(await list.page.locator("hares-prs-page .row", { hasText: "Listing duplicate detection" }).textContent(), /2 comments to address/);
  assert.doesNotMatch(await list.page.locator("hares-prs-page .row", { hasText: "Jev view-picker spike" }).textContent(), /to address/);
  await list.close();
});

e2e("the Settings link shows a gear, on the desktop header and on a phone's Now screen", async () => {
  await scenario("waiting");
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const { page, close } = await open("/", { width, height });
    const icon = page.getByRole("link", { name: "Settings" }).locator("svg");
    await icon.waitFor();
    assert.equal(await icon.getAttribute("data-icon"), "gear");
    await close();
  }
});

e2e("on a desktop, the merge rail sits beside the description even when the description is one line", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs/thats-fair/150", { width: 1440, height: 900 });
  const merge = page.getByRole("button", { name: /merge/i }).first();
  await merge.waitFor();
  const [rail, main] = await Promise.all([merge.boundingBox(), page.locator("hares-pr-detail-page .main").boundingBox()]);
  assert.ok(rail.x > main.x + main.width - 1, `the rail starts right of the main column (rail x ${Math.round(rail.x)}, main ends ${Math.round(main.x + main.width)})`);
  assert.ok(rail.y < main.y + 200, "the rail starts at the top of the page body, not under the comments");
  await close();
});

e2e("on a phone, a pull request's own Review and Merge bar is not covered by the bottom bar", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs/thats-fair/148");
  const review = page.getByRole("button", { name: "Review", exact: true }).last();
  await review.waitFor();
  const onTop = await review.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return Boolean(hit && el.contains(hit));
  });
  assert.equal(onTop, true, "the Review button is the element a tap at its centre reaches");
  await close();
});

e2e("running text on the GitHub screens has no tabular figures, which put a space before commas and full stops", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs", { width: 1440, height: 900 });
  await page.locator(".gh-page").waitFor();
  const features = await page.locator(".gh-page").evaluate((el) => getComputedStyle(el).fontFeatureSettings);
  assert.doesNotMatch(features, /tnum/);
  await close();
});

e2e("an answer is sent with the status and sequence the person saw, for the question they picked, and the card goes away", async () => {
  await scenario("waiting");
  const { page, close } = await open("/");
  await page.getByRole("button", { name: "Send answer" }).waitFor();
  await settle(page);
  assert.equal(await page.getByRole("button", { name: "Send answer" }).isDisabled(), true, "nothing is sent before something is picked");
  await page.getByRole("radio", { name: /Keep ESLint/ }).click();
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.getByText("Answer sent. The session is working again.").waitFor();
  assert.equal(demo.calls.length, 1);
  assert.deepEqual(demo.calls[0].body, {
    questionId: "q-templates",
    expect: { terminalId: "term-1", sessionId: THATS_FAIR, status: "blocked", seq: 41 },
    answers: [{ kind: "option", n: 1 }],
  });
  await page.getByText("That’s Fair is asking").waitFor({ state: "detached" });
  await close();
});

e2e("with three questions waiting, previous and next move through them and each answer goes to its own question", async () => {
  await scenario("queue");
  const { page, close } = await open("/");
  await page.getByText("1 of 3").waitFor();
  await page.getByRole("button", { name: "Next question" }).click();
  await page.getByText("2 of 3").waitFor();
  await page.getByText("Which view should the gift list use by default?").waitFor();
  await page.waitForTimeout(600); // taps are ignored while the card is moving, so a finger can't land on the wrong one
  await page.getByRole("radio", { name: /Grid/ }).click();
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.getByText("Answer sent.").waitFor();
  assert.equal(demo.calls[0].body.questionId, "q-gifts");
  assert.equal(demo.calls[0].body.expect.sessionId, ID(5));
  assert.deepEqual(demo.calls[0].body.answers, [{ kind: "option", n: 2 }]);
  await page.getByText("1 of 2").waitFor();
  await close();
});

e2e("a tap straight after the queue changes is ignored, so it can't answer the question that slid under the finger", async () => {
  await scenario("queue");
  const { page, close } = await open("/");
  await page.getByText("1 of 3").waitFor();
  await page.getByRole("radio", { name: /Keep ESLint/ }).click();
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    document.querySelector("[aria-label='Next question']").click();
  });
  await page.getByText("2 of 3").waitFor();
  const pick = page.getByRole("radio", { name: /Grid/ });
  await pick.dispatchEvent("click", { detail: 1 });
  await page.waitForTimeout(150);
  assert.equal(await pick.getAttribute("aria-checked"), "false", "the first tap after a move is dropped");
  await page.waitForTimeout(600);
  await pick.click();
  await page.waitForFunction(() => [...document.querySelectorAll("[role=radio]")].some((el) => el.textContent.includes("Grid") && el.getAttribute("aria-checked") === "true"));
  await close();
});

e2e("when the session moved since the person looked, nothing is applied and the screen says so", async () => {
  await scenario("waiting");
  // The browser logs the refused request itself; that refusal is what this test provokes.
  const { page, close } = await open("/", { expected: /status of 409/ });
  await page.getByRole("radio", { name: /Keep ESLint/ }).waitFor();
  await settle(page);
  await page.getByRole("radio", { name: /Keep ESLint/ }).click();
  await fetch(`${demo.url}/__demo/stale`);
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.getByText("The session changed since you looked; check it again").waitFor();
  await page.getByRole("button", { name: "Check again" }).waitFor();
  await page.getByRole("button", { name: "Check again" }).click();
  await page.getByRole("button", { name: "Send answer" }).waitFor();
  await close();
});

e2e("always allow shows the exact rule first and adds it only on the second step, with the confirmation", async () => {
  await scenario("permission");
  const { page, close } = await open(`/s/${JEV}`);
  await page.getByRole("button", { name: "Always allow in this repo" }).waitFor();
  await settle(page);
  await page.getByRole("button", { name: "Always allow in this repo" }).click();
  await page.getByText("Bash(pnpm add:*)").waitFor();
  assert.equal(demo.calls.length, 0, "the first tap only asks");
  await page.getByRole("button", { name: "Keep asking" }).click();
  await page.getByText("Bash(pnpm add:*)").waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Always allow in this repo" }).click();
  await page.getByRole("button", { name: "Add the rule" }).click();
  await page.getByText("Decision sent.").waitFor();
  assert.equal(demo.calls[0].path, "/api/approvals/p-pnpm-add");
  assert.deepEqual(demo.calls[0].body, { decision: "always", expect: { terminalId: "term-2", sessionId: JEV, status: "blocked", seq: 42 }, rule: "Bash(pnpm add:*)", confirm: true });
  await close();
});

e2e("a permission in the queue on Now is opened to decide, never decided from the list", async () => {
  await scenario("permission");
  const { page, close } = await open("/");
  await page.getByText("needs your OK").waitFor();
  assert.equal(await page.getByRole("button", { name: /Run once|Always allow/ }).count(), 0);
  await page.locator("hares-permission-summary").getByRole("link", { name: "Review" }).click();
  await page.waitForURL(new RegExp(`/s/${JEV}\\?q=p-pnpm-add`));
  await page.getByRole("button", { name: "Run once" }).waitFor();
  await close();
});

e2e("the terminal sends one key from its keycap, and a lit Ctrl turns the next typed letter into a control key", async () => {
  await scenario("waiting");
  const { page, close } = await open(`/s/${THATS_FAIR}/terminal`);
  await page.getByText("Chat about this").waitFor();
  await page.getByRole("button", { name: "Escape" }).click();
  await page.waitForResponse((response) => response.url().includes("/screen"));
  assert.deepEqual(demo.calls[0].body.keys, ["escape"]);
  assert.equal(demo.calls[0].body.expect.seq, 41);
  await page.getByRole("button", { name: "Control, then the next key" }).click();
  await page.getByRole("textbox", { name: "Type into the terminal" }).fill("c");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForResponse((response) => response.url().includes("/screen"));
  assert.deepEqual(demo.calls[1].body.keys, ["ctrl-c"]);
  await close();
});

e2e("starting from a command sends the repo, the command and what it is for, and opens the new session", async () => {
  await scenario("waiting");
  const { page, close } = await open("/start");
  await page.getByRole("tab", { name: "mexxi" }).waitFor();
  await settle(page); // taps right after load are dropped on purpose, as a person's would be
  await page.getByRole("tab", { name: "mexxi" }).click();
  await page.getByRole("radio", { name: "eduline-ai-shop" }).click();
  await page.getByRole("radio", { name: /lesti/ }).click();
  await page.getByLabel("For").fill("#152");
  // The preview re-renders after the input; wait for it rather than read it once.
  await page.locator("code", { hasText: 'claude "/lesti #152"' }).last().waitFor({ timeout: 5000 });
  await page.getByRole("button", { name: "Start session" }).click();
  await page.waitForURL(/\/s\/00000000-0000-4000-8000-0000000001/);
  assert.deepEqual({ ...demo.calls[0].body, clientId: "x" }, { clientId: "x", repo: "eduline-ai-shop", kind: "command", command: "lesti", args: "#152" });
  await close();
});

e2e("starting from a pull request names the pull request and what to ask for", async () => {
  await scenario("waiting");
  const { page, close } = await open("/start?pr=148&repo=thats-fair");
  await page.getByRole("radio", { name: "Address the review comments" }).waitFor();
  await page.getByRole("button", { name: "Start session" }).click();
  await page.waitForURL(/\/s\//);
  assert.deepEqual({ ...demo.calls[0].body, clientId: "x" }, { clientId: "x", repo: "thats-fair", kind: "pr", pr: 148, ask: "review-comments" });
  await close();
});

e2e("old links open the new screens: a run link its session, an approval link its session with the prompt open", async () => {
  await scenario("permission");
  let opened = await open(`/runs/${THATS_FAIR}`);
  await opened.page.waitForURL(`**/s/${THATS_FAIR}`);
  await opened.close();
  opened = await open("/approvals/p-pnpm-add");
  await opened.page.waitForURL(new RegExp(`/s/${JEV}\\?q=p-pnpm-add`));
  await opened.close();
});

e2e("the theme follows the device until a choice is made, and the choice survives a reload", async () => {
  await scenario("waiting");
  const { page, close } = await open("/settings", { colorScheme: "light" });
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const light = await background();
  await page.getByRole("radio", { name: "Dark" }).click();
  await page.waitForFunction(() => document.documentElement.dataset["theme"] === "dark");
  assert.notEqual(await background(), light);
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset["theme"]), "dark");
  await page.getByRole("radio", { name: "System" }).click();
  await page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
  assert.equal(await background(), light);
  await close();
});

e2e("with atlas unreachable the screen says so with the last-seen time and offers no question to answer", async () => {
  await scenario("offline");
  const { page, close } = await open("/");
  // A thin strip under the header says so; it never covers what the screen shows.
  await page.getByRole("status").filter({ hasText: /^Reconnecting to atlas\. What you see is from \d\d:\d\d\.$/ }).first().waitFor();
  await page.getByText("Can’t see atlas right now").waitFor();
  assert.match(await page.getByRole("img", { name: /atlas offline, last seen at \d\d:\d\d/ }).getAttribute("aria-label"), /last seen at/);
  assert.equal(await page.getByRole("button", { name: "Send answer" }).count(), 0);
  await close();
});

e2e("the lantern breathes while a session waits, and stands still under reduced motion", async () => {
  await scenario("waiting");
  for (const [reducedMotion, expected] of [["no-preference", "breathe"], ["reduce", "none"]]) {
    const { page, close } = await open("/", { reducedMotion });
    const animation = await page.locator(".lantern").first().evaluate((el) => getComputedStyle(el).animationName);
    assert.equal(animation, expected);
    await close();
  }
});

e2e("on a desktop J and K move between sessions, a number picks an option without sending it, and E interrupts", async () => {
  await scenario("waiting");
  const { page, close } = await open("/", { width: 1440, height: 900 });
  await page.getByRole("heading", { name: "Move lint to oxlint and oxfmt" }).waitFor();
  await page.keyboard.press("j");
  await page.getByRole("heading", { name: "Fix verify:ci lint errors" }).waitFor();
  await page.keyboard.press("k");
  await page.getByRole("heading", { name: "Move lint to oxlint and oxfmt" }).waitFor();
  await page.getByRole("radio", { name: /Drop template linting/ }).waitFor();
  await settle(page);
  await page.keyboard.press("2");
  await page.waitForFunction(() => [...document.querySelectorAll("[role=radio]")].some((el) => el.textContent.includes("Drop template") && el.getAttribute("aria-checked") === "true"));
  assert.equal(demo.calls.length, 0, "picking sends nothing");
  await page.keyboard.press("e");
  await page.waitForFunction(() => true);
  await page.waitForTimeout(300);
  assert.equal(demo.calls[0].path, `/api/sessions/${THATS_FAIR}/esc`);
  await close();
});

e2e("notification choices are saved as they are made, and Settings links the machine health page, which loads", async () => {
  await scenario("waiting");
  const { page, close } = await open("/settings/notifications");
  await page.getByRole("switch", { name: "A PR is ready to merge" }).click();
  await page.waitForTimeout(200);
  assert.equal(demo.calls[0].method, "PUT");
  assert.equal(demo.calls[0].body.events.prReady, true);
  await page.goto(`${demo.url}/settings`);
  const href = await page.getByRole("link", { name: /Machine health/ }).getAttribute("href");
  assert.equal(href, "/ext/atlas-ops/");
  assert.equal((await fetch(demo.url + href)).status, 200);
  await close();
});

e2e("ending a session needs the second, confirming tap, and then leaves for Now", async () => {
  await scenario("waiting");
  const { page, close } = await open(`/s/${ID(4)}`);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("button", { name: "End session" }).click();
  assert.equal(demo.calls.length, 0, "the first tap only asks");
  await page.getByText("Closes its herdr pane.").waitFor();
  await page.getByRole("group", { name: "Confirm ending the session" }).getByRole("button", { name: "End session" }).click();
  await page.waitForURL(`${demo.url}/`);
  assert.equal(demo.calls[0].path, `/api/sessions/${ID(4)}/end`);
  assert.equal(demo.calls[0].body.confirm, true);
  await close();
});


// --- Phone feedback (v8): zoom, overflow, scroll, the bottom bar, sessions, screenshots, issues and CI.

/** Every route the app has, with the scenario it is drawn in. */
const ROUTES = [...new Set(SCREENS.map(([, route]) => route))];

// Break caught: something on a screen (a long title, a code block, a table, a row of chips) wider than a 390 pixel
// phone, so the page scrolls sideways or opens zoomed out.
e2e("no screen is wider than a 390 pixel phone", async () => {
  await scenario("waiting");
  const wide = [];
  for (const route of ROUTES) {
    const { page, close } = await open(route);
    await page.waitForLoadState("networkidle");
    const found = await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const over = [...document.querySelectorAll("body *")].filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.right > width + 1 && !el.closest("pre, .gh-table, .gh-tabs, [role=tablist], .scroll-x, dialog");
      }).slice(0, 3).map((el) => el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.split(" ").slice(0, 2).join(".") : ""));
      return { scroll: document.documentElement.scrollWidth, width, over };
    });
    if (found.scroll > found.width || found.over.length) wide.push(route + ": " + found.scroll + " > " + found.width + " " + found.over.join(", "));
    await close();
  }
  assert.deepEqual(wide, []);
});

// Break caught: a field under 16px (iOS zooms on focus), a viewport that lets a tap zoom, or the double-tap delay back.
e2e("tapping the bottom bar and focusing fields never zooms a phone in, and every field is at least 16 pixels", async () => {
  await scenario("waiting");
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, colorScheme: "dark", serviceWorkers: "block" });
  const page = await context.newPage();
  await page.goto(demo.url + "/");
  await page.locator("#main").waitFor();
  assert.match(await page.locator('meta[name="viewport"]').getAttribute("content"), /^width=device-width, initial-scale=1\b/);
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).touchAction), "manipulation");
  const scale = () => page.evaluate(() => window.visualViewport.scale);
  for (const tab of [/Pull requests/, /^Issues$/, /CI$/, /^Now$/]) {
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: tab }).tap();
    await page.waitForTimeout(350);
    assert.equal(await scale(), 1, "after tapping " + tab);
  }
  const small = [];
  for (const [route, field] of [["/issues", "Search issues"], ["/issues/new", "Title"], ["/s/" + THATS_FAIR + "/terminal", "Type into the terminal"], ["/start", null]]) {
    await page.goto(demo.url + route);
    await page.locator("#main").waitFor();
    await page.waitForLoadState("networkidle");
    small.push(...await page.evaluate((where) => [...document.querySelectorAll("input:not([type=checkbox]):not([type=radio]), textarea, select")]
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => where + " " + (el.id || el.name || el.tagName)), route));
    if (field) {
      await page.getByLabel(field).first().tap();
      await page.waitForTimeout(300);
      assert.equal(await scale(), 1, "after focusing " + field);
    }
  }
  assert.deepEqual(small, [], "fields under 16 pixels");
  await context.close();
});

// Break caught: switching tabs always lands at the top, a newly opened screen opens part-way down, or Back loses the place.
e2e("each tab keeps its own scroll place, a new screen opens at the top, and back returns to where you were", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs", { height: 600 });
  await page.locator("hares-prs-page .row").nth(3).waitFor();
  await settle(page); // the screen's own restore to its saved place finishes first; a person's touch would end it at once
  await page.evaluate(() => window.scrollTo(0, 300));
  await page.waitForFunction(() => Math.abs(window.scrollY - 300) < 2);
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: /^Issues$/ }).click();
  await page.waitForURL(/\/issues$/);
  await page.waitForFunction(() => window.scrollY < 2, null, { timeout: 5000 }); // Issues opens at its own place, the top
  await nav.getByRole("link", { name: /Pull requests/ }).click();
  await page.waitForFunction(() => location.pathname === "/prs" && Math.abs(window.scrollY - 300) < 3, null, { timeout: 5000 });
  await page.locator("hares-prs-page .row .title a").nth(3).click();
  await page.waitForURL(/\/prs\/[^/]+\/\d+$/);
  await page.waitForFunction(() => window.scrollY < 2, null, { timeout: 5000 });
  await page.goBack();
  await page.waitForFunction(() => location.pathname === "/prs" && Math.abs(window.scrollY - 300) < 3, null, { timeout: 5000 });
  // A long pull request, scrolled down, must not take the list's place with it.
  // Clicked where it is: a click that scrolled the row into view first would move the list before it left.
  await page.locator("hares-prs-page .row .title a", { hasText: "Jev view-picker spike" }).evaluate((link) => link.click());
  await page.locator("#panel-description .gh-shots").waitFor();
  await page.evaluate(() => window.scrollTo(0, 900));
  await page.goBack();
  await page.waitForFunction(() => location.pathname === "/prs" && Math.abs(window.scrollY - 300) < 3, null, { timeout: 5000 });
  await page.waitForTimeout(400);
  assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - 300) < 3, "the list's place holds once the long page is gone");
  await close();
});

// Break caught: Markdown lists drawn as indented plain lines, with their numbers and bullets reset away.
e2e("lists in rendered Markdown keep their numbers and bullets", async () => {
  await scenario("clear");
  const { page, close } = await open("/s/" + THATS_FAIR);
  const ol = page.getByRole("log", { name: "Transcript" }).locator(".gh-prose ol").first();
  await ol.waitFor();
  assert.equal(await ol.evaluate((el) => getComputedStyle(el).listStyleType), "decimal");
  await close();
});

// Break caught: the bottom bar showing on a detail screen, where it covers the screen's own actions.
e2e("the bottom bar shows on the four main tabs only", async () => {
  await scenario("waiting");
  const shown = {};
  for (const route of ["/", "/prs", "/issues", "/ci", "/prs/thats-fair/148", "/issues/thats-fair/146", "/issues/new", "/s/" + THATS_FAIR, "/settings", "/start"]) {
    const { page, close } = await open(route);
    await page.waitForLoadState("networkidle");
    shown[route] = await page.getByRole("navigation", { name: "Main" }).count();
    await close();
  }
  assert.deepEqual(shown, { "/": 1, "/prs": 1, "/issues": 1, "/ci": 1, "/prs/thats-fair/148": 0, "/issues/thats-fair/146": 0, "/issues/new": 0, ["/s/" + THATS_FAIR]: 0, "/settings": 0, "/start": 0 });
});

// Break caught: a session opening at its first message, or a new message dragging you down while you read further up.
e2e("a session opens at its latest message, and while you read further up a button counts what came in", async () => {
  await scenario("clear");
  const { page, close } = await open("/s/" + THATS_FAIR, { height: 640 });
  await page.getByRole("log", { name: "Transcript" }).waitFor();
  await page.waitForFunction(() => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4, null, { timeout: 5000 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  await fetch(demo.url + "/__demo/message", { method: "POST", body: JSON.stringify({ sessionId: THATS_FAIR }) });
  const more = page.getByRole("button", { name: "1 new message" });
  await more.waitFor({ timeout: 5000 });
  assert.ok((await page.evaluate(() => window.scrollY)) < 50, "reading further up is not interrupted");
  await more.click();
  await page.waitForFunction(() => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4, null, { timeout: 5000 });
  await close();
});

// Break caught: a session's markdown shown as raw symbols, or its code block losing the file name and copy button.
e2e("a session's reply renders its heading, list, table, quote and a code block with its file name and a copy button", async () => {
  await scenario("clear");
  const { page, close } = await open("/s/" + THATS_FAIR);
  const log = page.getByRole("log", { name: "Transcript" });
  await log.getByRole("heading", { name: "Where the jobs page stands" }).waitFor();
  assert.equal(await log.locator("ol li").count(), 2);
  assert.equal(await log.locator("table th").count(), 3);
  await log.locator("blockquote").waitFor();
  assert.equal(await log.locator(".gh-code-head").first().textContent(), "src/jobs/viva.ts");
  await log.getByRole("button", { name: "Copy src/jobs/viva.ts" }).waitFor();
  await close();
});

// Break caught: pasted line breaks squashed on the way, or herdr refusing a message shown as a lost connection with
// the text thrown away.
e2e("a pasted multi-line message is sent with its line breaks, and herdr refusing one shows as an error that keeps the text", async () => {
  await scenario("clear");
  const { page, close } = await open("/s/" + THATS_FAIR, { expected: /status of 502/ });
  const box = page.getByRole("textbox", { name: "Message the session" }).first();
  await box.waitFor();
  await settle(page);
  const pasted = "Two notes on the list artboard:\n\n1. The meta line lines up with the title.\n2. Keep the check bars in their own column.\n\n" + "x".repeat(10_000);
  await box.fill(pasted);
  await page.getByText(/^6 lines\. Pasted text keeps its line breaks\.$/).first().waitFor();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByText("Message sent.").waitFor();
  assert.equal(demo.calls.at(-1).path, "/api/sessions/" + THATS_FAIR + "/steer");
  assert.equal(demo.calls.at(-1).body.text, pasted, "sent whole, line breaks and all");
  await fetch(demo.url + "/__demo/refuse-steer", { method: "POST" });
  await box.fill("Also run the tests\nand tell me what changed");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const banner = page.locator("hares-banner").filter({ hasText: "herdr didn’t accept that message." });
  await banner.waitFor();
  assert.match(await banner.textContent(), /Your text is kept\. It said: Invalid text\./);
  assert.equal(await banner.locator("svg").getAttribute("data-icon"), "alert", "an error, never the offline sign");
  assert.equal(await box.inputValue(), "Also run the tests\nand tell me what changed");
  assert.equal(await page.getByText(/^Reconnecting/).count(), 0, "no lost-connection strip for a refusal");
  await close();
});

// Break caught: screenshots in a description shown as raw links or full-width one under another, or no way to see one full size.
e2e("screenshots in a description show as previews, before and after side by side, and open full size", async () => {
  await scenario("waiting");
  const { page, close } = await open("/prs/eduline-ai-shop/231");
  const shots = page.locator("#panel-description .gh-shots figure");
  await shots.nth(2).waitFor();
  const [before, after] = await Promise.all([shots.nth(0).boundingBox(), shots.nth(1).boundingBox()]);
  assert.ok(Math.abs(before.y - after.y) < 2 && after.x > before.x + before.width - 1, "before and after sit side by side");
  const src = await shots.nth(0).locator("img").getAttribute("src");
  assert.match(src, /^\/api\/image\?u=https%3A%2F%2Fgithub\.com%2Fuser-attachments%2F/, "loaded through the server, which holds the token");
  assert.equal((await fetch(demo.url + src)).headers.get("content-type"), "image/png");
  await settle(page);
  await page.getByRole("button", { name: /^Open screenshot 1 of 3: Before, jobs list/ }).click();
  const box = page.getByRole("dialog", { name: "Screenshot" });
  await box.getByText("1 of 3").waitFor();
  await box.getByRole("button", { name: "Next screenshot" }).click();
  await box.getByText("2 of 3").waitFor();
  assert.equal(await box.locator("img").getAttribute("alt"), "After, jobs list");
  await page.keyboard.press("Escape");
  await box.waitFor({ state: "hidden" });
  await close();
});

// Break caught: an issue row going to github.com, or Start on the issue's page not starting /wettaq on it.
e2e("an issue opens inside the app with its description and comments, and Start runs /wettaq on it", async () => {
  await scenario("waiting");
  const { page, close } = await open("/issues");
  await page.getByRole("link", { name: /Map pins overlap on phones/ }).click();
  await page.waitForURL(/\/issues\/thats-fair\/146$/);
  await page.getByRole("heading", { name: "Map pins overlap on phones", level: 1 }).waitFor();
  await page.getByRole("heading", { name: "To reproduce" }).waitFor();
  await page.getByText("Seen again on the listing page.").waitFor();
  await settle(page);
  await page.getByRole("button", { name: /^Start \/wettaq$/ }).click();
  await page.waitForURL(/\/s\//);
  assert.deepEqual({ ...demo.calls.at(-1).body, clientId: undefined }, { kind: "issue", repo: "thats-fair", issue: 146, clientId: undefined });
  await close();
});

e2e("a new issue sends its repo, title, description and labels, previews its markdown, and can start /wettaq on it", async () => {
  await scenario("waiting");
  const { page, close } = await open("/issues/new");
  await page.getByRole("radio", { name: "thats-fair" }).waitFor();
  await settle(page);
  await page.getByRole("radio", { name: "mexxi" }).click();
  await page.getByLabel("Title").fill("Session view jumps to the top after an answer");
  await page.getByLabel("Description").fill("After answering, the transcript **scrolls back** to the top.");
  await page.getByRole("tab", { name: "Preview" }).click();
  await page.locator("hares-new-issue-page .preview strong", { hasText: "scrolls back" }).waitFor();
  await page.getByRole("checkbox", { name: "bug" }).click();
  await page.getByLabel(/Start \/wettaq on it right away/).check();
  await page.getByRole("button", { name: "Create issue" }).click();
  await page.waitForURL(/\/s\//);
  const sent = demo.calls.find((call) => call.path === "/api/issues");
  assert.deepEqual(sent.body, { repo: "mexxi", title: "Session view jumps to the top after an answer", body: "After answering, the transcript **scrolls back** to the top.", labels: ["bug"], startSession: true });
  await close();
});

// Break caught: "Main is green" over repos with no runs, or a configured repo missing from CI or Issues.
e2e("CI and Issues account for every configured repo, and CI only says green with runs behind it", async () => {
  await scenario("waiting");
  const ci = await open("/ci");
  await ci.page.getByRole("heading", { name: "Main is red in one repo", level: 1 }).waitFor();
  await ci.page.getByText("3 repos have no workflows: alexportelli, vot.mt and atlas-ops").waitFor();
  await ci.page.getByText("1 repo couldn’t be read: household").waitFor();
  const rows = await ci.page.locator("hares-ci-page .row .name").allTextContents();
  assert.deepEqual(rows, ["verifika", "eduline-shopify-tools", "thats-fair", "eduline-ai-shop", "mexxi"], "failing first, then running, then green");
  await ci.close();
  const issues = await open("/issues");
  await issues.page.locator("details.quiet summary").waitFor();
  await issues.page.locator("details.quiet summary").click();
  const quiet = await issues.page.locator("details.quiet").textContent();
  assert.match(quiet, /No open issues: mexxi, verifika, eduline-shopify-tools, atlas-ops, alexportelli and vot\.mt\./);
  assert.match(quiet, /household couldn’t be read/);
  await issues.close();
});

// Break caught: the run track shown on a session that is no mexxi run, or the wrong step called current.
e2e("a mexxi run shows its six steps on Now and under the session's header, and opens ibni's details", async () => {
  await scenario("waiting");
  const { page, close } = await open("/");
  const track = page.getByRole("button", { name: /^mexxi run: checked, step 4 of 6\./ });
  await track.waitFor();
  assert.equal(await page.getByRole("button", { name: /^mexxi run:/ }).count(), 2, "only the two sessions in a mexxi run have a track");
  await settle(page);
  await track.click();
  const sheet = page.locator("dialog[open]");
  await sheet.getByText("~/.mexxi/worktrees/verifika/fix-lint").waitFor();
  await sheet.getByText("Port 4312").waitFor();
  await close();
});
