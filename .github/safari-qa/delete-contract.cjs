const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const nextOrigin = new URL(process.env.SYU_TEST_ORIGIN || "http://localhost:3124").origin;
const label = process.env.SYU_TEST_LABEL || "patched";
const postId = "1";
const postPath = `/posts/${postId}`;
const apiPath = `/api${postPath}`;
const commentsPath = `${apiPath}/comments`;
const meta = { evaluatedAt: "2026-12-02T09:00:00+09:00", requestId: "local-browser-fixture" };
const envelope = (data) => ({ data, meta });
const error = (code) => ({ error: { code }, meta });
const userBySession = {
  owner: { userId: "11", name: "브라우저 테스트 작성자", role: "STUDENT" },
  visitor: { userId: "12", name: "브라우저 테스트 방문자", role: "STUDENT" },
  third: { userId: "13", name: "다른 학생", role: "STUDENT" },
};
const sessionByEmail = {
  "safari-fixture-owner@syuin.ac.kr": "owner",
  "safari-fixture-visitor@syuin.ac.kr": "visitor",
};
const post = {
  postId,
  type: "TAXI",
  title: "석계역 → 삼육대학교",
  postStatus: "OPEN",
  referenceTime: "2026-12-02T11:25:00+09:00",
  participationDeadline: "2026-12-02T11:15:00+09:00",
  capacity: 4,
  currentMemberCount: 1,
  remainingSeats: 3,
  joinable: true,
  departure: "석계역",
  destination: "삼육대학교",
  content: "Safari 브라우저 검증용 모집 상세",
  author: { displayName: "브라우저 테스트 모집글 작성자" },
  createdAt: "2026-12-02T08:50:00+09:00",
  updatedAt: "2026-12-02T08:50:00+09:00",
  viewer: {
    isAuthor: false,
    myParticipationStatus: "NONE",
    canJoin: true,
    canCancel: false,
    canEdit: false,
    canEditCore: false,
    canViewCommunicationUrl: false,
  },
};

function makeBackend() {
  const ownerComment = "삭제 확인용 본인 댓글";
  const otherComment = "유지되어야 하는 다른 학생 댓글";
  const deniedComment = "권한 거절 검증용 댓글";
  const rows = [
    { commentId: "21", owner: "owner", content: ownerComment, isDeleted: false },
    { commentId: "22", owner: "third", content: otherComment, isDeleted: false },
    { commentId: "23", owner: "owner", content: deniedComment, isDeleted: false },
  ];
  const requests = [];
  const unknown = [];

  async function handle(request, response, requestPath) {
    const { method, headers } = request;
    let body = "";
    for await (const chunk of request) body += chunk;
    const session = /(?:^|; )JSESSIONID=(owner|visitor)(?:;|$)/.exec(headers.cookie ?? "")?.[1];
    const csrf = headers["x-xsrf-token"] ?? "";
    function send(status, json, responseHeaders = {}) {
      requests.push({
        method,
        path: requestPath,
        status,
        session: session ?? null,
        csrfMatched: csrf === `fixture-csrf-${session ?? "anonymous"}`,
        hasRequestBody: body.length > 0,
        responseError: json?.error?.code ?? null,
      });
      response.writeHead(status, { ...(json === undefined ? {} : { "content-type": "application/json" }), ...responseHeaders });
      response.end(json === undefined ? undefined : JSON.stringify(json));
    }

    if (method === "GET" && requestPath === "/api/csrf") {
      return send(200, envelope({ headerName: "X-XSRF-TOKEN", token: `fixture-csrf-${session ?? "anonymous"}` }));
    }
    if (method === "POST" && requestPath === "/api/auth/local/login") {
      const credentials = JSON.parse(body || "null");
      const issued = sessionByEmail[credentials?.identifier];
      if (csrf !== "fixture-csrf-anonymous" || !issued || credentials.password !== "browser-fixture-only") {
        return send(403, error("TEST_LOGIN_INVALID"));
      }
      return send(200, userBySession[issued], { "set-cookie": `JSESSIONID=${issued}; Path=/; HttpOnly; SameSite=Lax` });
    }
    if (!session) return send(401, error("AUTHENTICATION_REQUIRED"));
    if (method === "GET" && requestPath === "/api/users/me/participations") {
      return send(200, envelope({ content: [] }));
    }
    if (method === "GET" && requestPath === apiPath) return send(200, envelope(post));
    if (method === "GET" && requestPath === commentsPath) {
      return send(200, envelope({
        content: rows.filter((row) => !row.isDeleted).map((row) => ({
          commentId: row.commentId,
          authorName: userBySession[row.owner].name,
          content: row.content,
          createdAt: "2026-12-02T08:55:00+09:00",
          // Inject one stale permission flag to exercise the UI's server rejection path.
          isMine: row.owner === session || (session === "visitor" && row.commentId === "23"),
        })),
      }));
    }
    if (method === "DELETE" && requestPath.startsWith(`${commentsPath}/`)) {
      const id = requestPath.slice(commentsPath.length + 1);
      const row = rows.find((entry) => entry.commentId === id && !entry.isDeleted);
      if (csrf !== `fixture-csrf-${session}` || body.length > 0) return send(403, error("CSRF_INVALID"));
      if (!row) return send(404, error("COMMENT_NOT_FOUND"));
      if (row.owner !== session) return send(403, error("COMMENT_FORBIDDEN"));
      row.isDeleted = true;
      return send(204);
    }
    unknown.push(`${method} ${requestPath}`);
    return send(404, error("API_NOT_FOUND"));
  }

  return { ownerComment, otherComment, deniedComment, rows, requests, unknown, handle };
}

async function startFixture(port = 0) {
  if (!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(nextOrigin)) {
    throw new Error("Test frontend must run on localhost.");
  }
  const backend = makeBackend();
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const upstream = new URL(request.url, nextOrigin);
    if (upstream.origin !== nextOrigin) {
      response.writeHead(400).end();
      return;
    }
    if (request.method === "GET" && upstream.pathname === "/__qa_backend_evidence") {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ requests: backend.requests, unknown: backend.unknown, rows: backend.rows }));
      return;
    }
    if (upstream.pathname.startsWith("/api/")) {
      void backend.handle(request, response, upstream.pathname).catch((failure) => {
        backend.unknown.push(String(failure));
        response.writeHead(500).end();
      });
      return;
    }
    const relay = http.request(upstream, { method: request.method, headers: request.headers }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    });
    relay.on("error", (failure) => response.writeHead(502).end(String(failure)));
    request.pipe(relay);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", (failure) => {
      if (failure.code !== "ECONNRESET") backend.unknown.push(String(failure));
    });
  });
  server.on("upgrade", (request, socket, head) => {
    const upstream = new URL(request.url, nextOrigin);
    if (upstream.origin !== nextOrigin) return socket.destroy();
    const relay = http.request(upstream, { method: request.method, headers: request.headers });
    relay.on("upgrade", (response, remote, remainder) => {
      let reply = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`;
      for (const [name, value] of Object.entries(response.headers)) reply += `${name}: ${value}\r\n`;
      socket.write(`${reply}\r\n`);
      if (head.length) remote.write(head);
      if (remainder.length) socket.write(remainder);
      remote.pipe(socket).pipe(remote);
      socket.on("close", () => remote.destroy());
      remote.on("error", () => socket.destroy());
    });
    relay.on("error", () => socket.destroy());
    relay.end();
  });
  await new Promise((resolve, reject) => server.listen(port, "localhost", resolve).once("error", reject));
  const origin = `http://localhost:${server.address().port}`;
  const close = async () => new Promise((resolve) => {
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  });
  return { backend, close, origin };
}

async function openSession(browser, origin, role, log) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 1024 } });
  await context.route("**/*", (route) => {
    const target = new URL(route.request().url());
    return target.origin === origin ? route.continue() : route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => {
    for (const type of ["pointerdown", "mousedown", "focusout", "mouseup", "click"]) {
      document.addEventListener(type, (event) => {
        if (!(event.target instanceof Element)) return;
        const option = event.target.closest('[role="menuitem"]');
        if (!option) return;
        console.debug("fixture-menu-event", JSON.stringify({
          type, caption: option.textContent.trim(),
          relatedTarget: event.relatedTarget?.tagName ?? null,
          defaultPrevented: event.defaultPrevented,
        }));
      }, true);
    }
  });
  page.on("pageerror", (failure) => log.pageErrors.push(`${role}: ${failure.stack ?? failure.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") log.consoleErrors.push({ role, text: message.text(), url: message.location().url });
    if (message.type() === "debug" && message.text().startsWith("fixture-menu-event ")) {
      log.menuEvents.push({ role, ...JSON.parse(message.text().slice("fixture-menu-event ".length)) });
    }
  });
  page.on("response", (response) => {
    const at = new URL(response.url());
    if (at.origin === origin && at.pathname.startsWith("/api/")) {
      log.browserNetwork.push({ role, method: response.request().method(), path: at.pathname, status: response.status() });
    }
  });
  await page.goto(`${origin}/login?next=${encodeURIComponent(postPath)}`, { waitUntil: "domcontentloaded" });
  try {
    await page.waitForLoadState("networkidle");
    await page.locator('input[name="email"]').fill(`safari-fixture-${role}@syuin.ac.kr`);
    await page.locator('input[name="password"]').fill("browser-fixture-only");
    await page.getByRole("button", { name: "로그인", exact: true }).click();
    await page.waitForURL(`${origin}${postPath}`);
  } catch (failure) {
    log.loginScreen = await page.locator("main").innerText({ timeout: 2500 }).catch(() => page.url());
    await page.screenshot({ path: path.join(__dirname, `${label}-${log.engine.replaceAll(" ", "-")}-login-troubleshooting.png`) });
    throw failure;
  }
  await page.getByRole("article").getByText(post.content, { exact: true }).waitFor();
  assert.equal((await context.cookies(origin)).find((cookie) => cookie.name === "JSESSIONID")?.httpOnly, true);
  return { context, page };
}

const row = (page, text) => page.getByRole("listitem").filter({ hasText: text });
const confirmation = (page) => page.getByRole("dialog", { name: "댓글을 삭제할까요?" });
async function openDelete(page, comment) {
  await row(page, comment).getByRole("button", { name: "내 댓글 더보기" }).click();
  await row(page, comment).getByRole("menuitem", { name: "댓글 삭제" }).click();
  await confirmation(page).waitFor();
}

async function verifyCopiedLink({ context, page }, name, origin) {
  const currentTitle = await page.locator("h1#post-title").innerText();
  await page.getByRole("button", { name: "더보기", exact: true }).click();
  await page.getByRole("menuitem", { name: "링크 복사" }).click();
  const status = page.getByText("링크를 복사했어요.", { exact: true });
  await status.waitFor();
  await status.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(__dirname, `${label}-${name}-real-route-copy.png`) });
  let readMethod;
  let pastedUrl;
  if (name === "webkit") {
    await context.grantPermissions(["clipboard-read"], { origin });
    await page.evaluate(() => {
      const target = document.createElement("button");
      target.type = "button";
      target.id = "qa-copy-read-target";
      target.textContent = "Verify native clipboard";
      target.style.cssText = "position:fixed;top:0;left:0;z-index:99999";
      target.addEventListener("click", async () => {
        try {
          target.dataset.copyResult = await navigator.clipboard.readText();
        } catch (failure) {
          target.dataset.copyError = String(failure);
        }
      });
      document.body.append(target);
    });
    await page.locator("#qa-copy-read-target").click();
    const result = await page.waitForFunction(() => {
      const { copyResult, copyError } = document.querySelector("#qa-copy-read-target").dataset;
      return copyResult === undefined && copyError === undefined ? null : { copyResult, copyError };
    });
    const payload = await result.jsonValue();
    assert.equal(payload.copyError, undefined);
    pastedUrl = payload.copyResult;
    readMethod = "native clipboard API read in test context with clipboard-read permission";
  } else {
    await page.evaluate(() => {
      const pasteTarget = document.createElement("textarea");
      pasteTarget.id = "qa-copy-paste-target";
      pasteTarget.style.cssText = "position:fixed;top:0;left:0;z-index:99999;width:40px;height:40px";
      document.body.append(pasteTarget);
      pasteTarget.focus();
    });
    await page.keyboard.press("ControlOrMeta+V");
    await page.waitForFunction(() => document.querySelector("#qa-copy-paste-target")?.value);
    pastedUrl = await page.locator("#qa-copy-paste-target").inputValue();
    readMethod = "native Ctrl+V paste";
  }
  assert.equal(pastedUrl, `${origin}${postPath}`);
  const tab = await context.newPage();
  try {
    await tab.goto(pastedUrl, { waitUntil: "domcontentloaded" });
    assert.equal(await tab.locator("h1#post-title").innerText(), currentTitle);
    return { pastedUrl, tabTitle: currentTitle, readMethod };
  } finally {
    await tab.close();
  }
}

async function run(name) {
  const { chromium, webkit } = require(process.env.SYU_PLAYWRIGHT_PACKAGE);
  const browser = name === "chrome" ? await chromium.launch({ channel: "chrome" }) : await webkit.launch();
  const { backend, origin, close } = await startFixture();
  const log = {
    label,
    engine: name === "chrome" ? "Google Chrome" : "Playwright WebKit",
    version: browser.version(),
    pageErrors: [],
    consoleErrors: [],
    menuEvents: [],
    browserNetwork: [],
    verified: [],
  };
  try {
    const owner = await openSession(browser, origin, "owner", log);
    log.verified.push("owner login, HttpOnly fixture session, authenticated post detail");
    await row(owner.page, backend.ownerComment).waitFor();
    await openDelete(owner.page, backend.ownerComment);
    assert.equal(backend.requests.filter(({ method }) => method === "DELETE").length, 0);
    await confirmation(owner.page).getByRole("button", { name: "돌아가기" }).click();
    await confirmation(owner.page).waitFor({ state: "hidden" });
    assert.equal(backend.requests.filter(({ method }) => method === "DELETE").length, 0);
    await openDelete(owner.page, backend.ownerComment);
    const deleted = owner.page.waitForResponse((response) => response.request().method() === "DELETE" && response.url().endsWith(`${commentsPath}/21`));
    await confirmation(owner.page).getByRole("button", { name: "댓글 삭제" }).click();
    assert.equal((await deleted).status(), 204);
    const deleteStatus = owner.page.getByText("댓글이 삭제됐어요.", { exact: true });
    await deleteStatus.waitFor();
    await row(owner.page, backend.ownerComment).waitFor({ state: "detached" });
    await deleteStatus.scrollIntoViewIfNeeded();
    await owner.page.screenshot({ path: path.join(__dirname, `${label}-${name}-comment-delete-success.png`) });
    await owner.page.reload({ waitUntil: "domcontentloaded" });
    await row(owner.page, backend.otherComment).waitFor();
    assert.equal(await row(owner.page, backend.ownerComment).count(), 0);
    assert.equal(backend.rows.find((entry) => entry.commentId === "21")?.isDeleted, true);
    log.verified.push("cancel sends no DELETE, confirmation sends 204 with fixture session/CSRF, hides row, reload leaves it hidden, fixture stores a soft deletion");
    try {
      log.copiedLink = await verifyCopiedLink(owner, name, origin);
      log.verified.push("native clipboard contents match the exact post URL, which opens the same authenticated post in a new tab");
    } catch (failure) {
      log.clipboardFailure = failure.stack ?? String(failure);
      process.exitCode = 1;
    }
    await owner.context.close();

    const visitor = await openSession(browser, origin, "visitor", log);
    await row(visitor.page, backend.otherComment).waitFor();
    assert.equal(await row(visitor.page, backend.otherComment).getByRole("button", { name: "내 댓글 더보기" }).count(), 0);
    await openDelete(visitor.page, backend.deniedComment);
    const denied = visitor.page.waitForResponse((response) => response.request().method() === "DELETE" && response.url().endsWith(`${commentsPath}/23`));
    await confirmation(visitor.page).getByRole("button", { name: "댓글 삭제" }).click();
    const rejected = await denied;
    assert.equal(rejected.status(), 403);
    assert.equal((await rejected.json()).error.code, "COMMENT_FORBIDDEN");
    const deniedAlert = visitor.page.locator('[role="alert"]').filter({ hasText: "댓글을 이용할 권한이 없어요" });
    await deniedAlert.waitFor();
    await row(visitor.page, backend.deniedComment).waitFor();
    assert.equal(backend.rows.find((entry) => entry.commentId === "23")?.isDeleted, false);
    await deniedAlert.scrollIntoViewIfNeeded();
    await visitor.page.screenshot({ path: path.join(__dirname, `${label}-${name}-comment-delete-denied.png`) });
    log.verified.push("visitor login; regular other person's row has no delete control; stale permission fixture returns 403 and UI keeps row and shows an alert");
    await visitor.context.close();
    assert.deepEqual(backend.unknown, []);
    assert.deepEqual(log.pageErrors, []);
    const expectedError = (record) => record.role === "visitor" && (record.url.endsWith(`${commentsPath}/23`) || (record.url === "" && /403|Forbidden/.test(record.text)));
    assert.deepEqual(log.consoleErrors.filter((record) => !expectedError(record)), []);
    assert.deepEqual(backend.requests.filter(({ method }) => method === "DELETE").map(({ status, session, csrfMatched, hasRequestBody }) => ({ status, session, csrfMatched, hasRequestBody })), [
      { status: 204, session: "owner", csrfMatched: true, hasRequestBody: false },
      { status: 403, session: "visitor", csrfMatched: true, hasRequestBody: false },
    ]);
    assert.deepEqual(log.browserNetwork.filter(({ status }) => status >= 400), [
      { role: "visitor", method: "DELETE", path: `${commentsPath}/23`, status: 403 },
    ]);
  } catch (failure) {
    log.failure = failure.stack ?? String(failure);
    process.exitCode = 1;
  } finally {
    log.fixtureRequests = backend.requests;
    log.fixtureUnexpectedRequests = backend.unknown;
    writeFileSync(path.join(__dirname, `${label}-${name}-delete-contract.json`), `${JSON.stringify(log, null, 2)}\n`);
    console.log(JSON.stringify({ label, engine: log.engine, version: log.version, verified: log.verified, failure: log.failure, clipboardFailure: log.clipboardFailure, pageErrors: log.pageErrors, consoleErrors: log.consoleErrors, fixtureUnexpectedRequests: backend.unknown }, null, 2));
    await browser.close();
    await close();
  }
}

module.exports = { startFixture };
if (require.main === module) {
  const action = process.argv[2] || "chrome";
  const task = action === "serve"
    ? startFixture(Number(process.argv[3] || 3126)).then(({ origin }) => console.info(`Fixture: ${origin}`))
    : run(action);
  task.catch((failure) => {
    console.error(failure);
    process.exitCode = 1;
  });
}
