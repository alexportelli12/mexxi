// Screenshots in descriptions come through the server, so a private repository's user attachments load
// without the browser ever holding the GitHub token. GitHub is a fake fetch.
import assert from "node:assert/strict";
import test from "node:test";
import { createImageProxy } from "../lib/image-proxy.mjs";

const TOKEN = "github_pat_" + "A1b2C3d4E5".repeat(8);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function fakeGithub(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, authorization: init.headers.Authorization ?? null, redirect: init.redirect });
    const route = routes[new URL(url).origin + new URL(url).pathname];
    return route ? route() : new Response("", { status: 404 });
  };
  return { fetch, calls };
}
const png = () => new Response(PNG, { status: 200, headers: { "Content-Type": "image/png", "Content-Length": String(PNG.length) } });
const redirect = (to) => () => new Response("", { status: 302, headers: { Location: to } });
const proxy = (github) => createImageProxy({ stateDir: "/unused", fetch: github.fetch, readToken: () => TOKEN });

// Break caught: the token sent to the host GitHub redirects to (a signed object URL that needs none), or not sent at
// all, so a private repository's screenshot never loads.
test("a user attachment is asked for with the token, and the redirect it answers with is followed without it", async () => {
  const github = fakeGithub({
    "https://github.com/user-attachments/assets/abc": redirect("https://private-user-images.githubusercontent.com/1/abc.png?jwt=signed"),
    "https://private-user-images.githubusercontent.com/1/abc.png": png,
  });
  const image = await proxy(github).get("https://github.com/user-attachments/assets/abc");
  assert.equal(image.type, "image/png");
  assert.deepEqual(image.body, PNG);
  assert.deepEqual(github.calls.map((call) => [new URL(call.url).hostname, call.authorization]), [["github.com", `Bearer ${TOKEN}`], ["private-user-images.githubusercontent.com", null]]);
  assert.ok(github.calls.every((call) => call.redirect === "manual"), "redirects are followed by hand, so each hop is checked");
});

test("only GitHub's image hosts are fetched: another host, a GitHub page or plain http is refused before any request", async () => {
  const github = fakeGithub({});
  for (const url of ["https://evil.example/a.png", "https://github.com/settings/tokens", "http://camo.githubusercontent.com/a", "https://user:pw@github.com/user-attachments/assets/a", "not a url"]) {
    await assert.rejects(proxy(github).get(url), (error) => error.status === 400, url);
  }
  assert.deepEqual(github.calls, []);
});

test("a redirect off GitHub's hosts is refused, and the token went to github.com only", async () => {
  const github = fakeGithub({ "https://github.com/user-attachments/assets/abc": redirect("https://evil.example/steal.png") });
  await assert.rejects(proxy(github).get("https://github.com/user-attachments/assets/abc"), (error) => error.status === 502);
  assert.deepEqual(github.calls.map((call) => new URL(call.url).hostname), ["github.com"]);
});

// Break caught: an SVG served from hares's own origin, where a script inside it would run with the app's rights.
test("an SVG or a page is refused rather than served from hares's origin, and a public image needs no token", async () => {
  const svg = fakeGithub({ "https://camo.githubusercontent.com/x": () => new Response("<svg/>", { status: 200, headers: { "Content-Type": "image/svg+xml" } }) });
  await assert.rejects(proxy(svg).get("https://camo.githubusercontent.com/x"), (error) => error.status === 415);
  assert.equal(svg.calls[0].authorization, null, "the token goes to github.com only");
  const html = fakeGithub({ "https://camo.githubusercontent.com/x": () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }) });
  await assert.rejects(proxy(html).get("https://camo.githubusercontent.com/x"), (error) => error.status === 415);
});
