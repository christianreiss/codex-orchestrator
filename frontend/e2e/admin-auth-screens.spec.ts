import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";

/** The signed-out screens share one frame: login, password reset, CLI approval, setup. */
async function signedOut(page: Page, methods = ["password"], passwordReset: "email" | "unavailable" = "email") {
  await page.route("**/admin/**", async (route) => {
    if (!route.request().headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(route.request().url()).pathname;
    let data: unknown = {};
    if (path === "/admin/auth/status") data = { authenticated: false, enforced: true, user: null, roles: [], capabilities: [], password_reset: passwordReset };
    else if (path === "/admin/auth/login/method") data = { methods, password_reset: passwordReset };
    else if (path === "/admin/ws/info") data = { enabled: false };
    await route.fulfill({ json: { status: "ok", data } });
  });
}

async function expectNoSeriousAxeFindings(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["critical", "serious"].includes(violation.impact ?? ""))).toEqual([]);
}

test("the front door forwards to the overview, or to sign-in when signed out", async ({ page }) => {
  await signedOut(page);
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/login$/);
  await expect(page.getByRole("heading", { name: "Sign in", level: 1 })).toBeVisible();
  await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
});

test("the sign-in page downloads none of the signed-in console", async ({ page }) => {
  await signedOut(page);
  const scripts: Promise<string>[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.endsWith(".js")) scripts.push(response.text());
  });
  await page.goto("/admin/login");
  await expect(page.getByRole("heading", { name: "Sign in", level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const bodies = await Promise.all(scripts);
  expect(bodies.length).toBeGreaterThan(0);
  // One string each from the shell, Chatty and the command palette.
  for (const marker of ["Skip to content", "Ask Chatty", "Search fleet or run a command"]) {
    expect(bodies.some((body) => body.includes(marker)), marker).toBe(false);
  }
});

test("a console page whose shell does not load says so and loads it on retry", async ({ page }) => {
  await installFixtures(page);
  let refuse = true;
  await page.route("**/admin/_app/immutable/**/*.js", async (route) => {
    const response = await route.fetch();
    if (refuse && (await response.text()).includes("Skip to content")) return route.abort();
    return route.fulfill({ response });
  });
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("heading", { name: "Console unavailable", level: 1 })).toBeVisible();
  refuse = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeAttached();
  await expect(page.getByRole("heading", { name: "Console unavailable" })).toHaveCount(0);
});

test("a slow session check shows the console's frame at once, with the mark where the shell keeps it", async ({ page }) => {
  await installFixtures(page);
  let answer!: () => void;
  const session = new Promise<void>((resolve) => { answer = resolve; });
  await page.route("**/admin/auth/status", async (route) => { await session; await route.fallback(); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/dashboard");
  const mark = page.locator("[data-brand-mark]").filter({ visible: true });
  await expect(mark).toBeVisible();
  const place = await mark.boundingBox();
  await expect(page.getByRole("status").filter({ hasText: "Loading…" })).toBeVisible();
  answer();
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeAttached();
  expect(await mark.boundingBox()).toEqual(place);
});

test("a console left open does not poll for a new release", async ({ page }) => {
  await page.clock.install();
  await installFixtures(page);
  const checks: string[] = [];
  page.on("request", (request) => { if (new URL(request.url()).pathname.endsWith("/_app/version.json")) checks.push(request.url()); });
  await page.goto("/admin/dashboard");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeAttached();
  const before = checks.length;
  // SvelteKit 3 checks every hour unless version.pollInterval is 0.
  await page.clock.runFor("03:00:00");
  expect(checks.length).toBe(before);
});

test("sign-in walks username, then password, with the reset path one click away", async ({ page }) => {
  await signedOut(page);
  await page.goto("/admin/login");
  await expect(page.getByRole("heading", { name: "Sign in", level: 1 })).toBeVisible();
  await page.getByLabel("Username").fill("operator");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByLabel("Password")).toBeFocused();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expectNoSeriousAxeFindings(page);
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await expect(page.getByRole("heading", { name: "Reset password", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send reset link" })).toBeVisible();
  await page.getByRole("button", { name: "Back to sign in" }).click();
  await expect(page.getByRole("heading", { name: "Sign in", level: 1 })).toBeVisible();
});

test("without a mail server, the reset path names what works instead of sending a link", async ({ page }) => {
  await signedOut(page, ["passkey", "password"], "unavailable");
  let requested = false;
  await page.route("**/admin/auth/password/request", (route) => { requested = true; return route.fulfill({ json: { status: "ok", data: { delivered: true } } }); });
  await page.goto("/admin/login");
  await page.getByLabel("Username").fill("operator");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Lost your passkey?" }).click();
  await expect(page.getByRole("heading", { name: "Reset password", level: 1 })).toBeVisible();
  await expect(page.getByText("Email is not set up on this server")).toBeVisible();
  await expect(page.getByTestId("reset-without-email")).toContainText("bin/install.sh reset-owner-password");
  await expect(page.getByTestId("reset-without-email")).toContainText("People");
  await expect(page.getByRole("button", { name: /reset link/ })).toHaveCount(0);
  await expect(page.getByText("Contact your fleet administrator")).toHaveCount(0);
  await expectNoSeriousAxeFindings(page);
  expect(requested).toBe(false);
  await page.getByRole("button", { name: "Back to sign in" }).click();
  await expect(page.getByRole("heading", { name: "Sign in", level: 1 })).toBeVisible();
});

test("a username leads to the passkey step, with the password one click away", async ({ page }) => {
  await signedOut(page, ["passkey", "password"]);
  await page.goto("/admin/login");
  await page.getByLabel("Username").fill("operator");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("button", { name: "Sign in with passkey" })).toBeVisible();
  await expectNoSeriousAxeFindings(page);
  await page.getByRole("button", { name: "Use your password instead" }).click();
  await expect(page.getByLabel("Password")).toBeFocused();
  await expect(page.getByRole("button", { name: "Use a passkey instead" })).toBeVisible();
});

/** One account with a passkey: the server answers the options without a name. */
async function namelessPasskey(page: Page) {
  await signedOut(page, ["passkey", "password"]);
  await page.route("**/admin/auth/passkey/login/options", (route) => route.fulfill({ json: { status: "ok", data: { challenge: "dGVzdC1jaGFsbGVuZ2U", rpId: "127.0.0.1", timeout: 60000, allowCredentials: [{ id: "AAAA", type: "public-key" }] } } }));
  // The browser's own dialog: open until the test dismisses it.
  await page.addInitScript(() => {
    const requests: ((reason: Error) => void)[] = [];
    Object.assign(window, { dismissPasskey: () => requests.splice(0).map((reject) => reject(new DOMException("Not allowed", "NotAllowedError"))).length });
    navigator.credentials.get = () => new Promise((_, reject) => { requests.push(reject); });
  });
}
/** The dialog opens only after the server has answered, so this waits for it. */
const dismissPasskey = (page: Page) => expect.poll(() => page.evaluate(() => (window as unknown as { dismissPasskey: () => number }).dismissPasskey())).toBeGreaterThan(0);

test("one account with a passkey is asked for it at once, and may still type its name", async ({ page }, testInfo) => {
  await namelessPasskey(page);
  await page.goto("/admin/login");
  await expect(page.getByRole("status").filter({ hasText: "Waiting for your passkey…" })).toBeVisible();
  await expect(page.getByLabel("Username")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("waiting.png") });
  // Dismissed: no error for a request nobody asked for; the name has the focus and the passkey stays on offer.
  await dismissPasskey(page);
  await expect(page.getByLabel("Username")).toBeFocused();
  await expect(page.getByRole("alert").filter({ hasText: /./ })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(page.getByText("Waiting for your passkey…")).toBeVisible();
  await dismissPasskey(page);
  await expect(page.getByText("No passkey was used. Try again.")).toBeVisible();
});

test("a passkey request that ends late does not take the password step away", async ({ page }) => {
  await namelessPasskey(page);
  await page.goto("/admin/login");
  await page.getByRole("button", { name: "Use your username instead" }).click();
  await page.getByLabel("Username").fill("operator");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Use your password instead" }).click();
  await page.getByLabel("Password").fill("half-typed");
  await dismissPasskey(page);
  await expect(page.getByLabel("Password")).toHaveValue("half-typed");
  await expect(page.getByRole("alert").filter({ hasText: /./ })).toHaveCount(0);
});

test("what is missing or wrong is said at its field", async ({ page }) => {
  await signedOut(page);
  await page.route("**/admin/auth/login", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 401, json: { status: "error", message: "Invalid username or password" } })
      : route.fallback(),
  );
  await page.goto("/admin/login");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByLabel("Username")).toHaveAccessibleDescription("Enter your username.");
  await expect(page.getByLabel("Username")).toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Username").fill("operator");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Password")).toBeFocused();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByLabel("Password")).toHaveAccessibleDescription("Enter your password.");
  await page.getByLabel("Password").fill("wrong-password");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Password")).toHaveAccessibleDescription("Invalid username or password");
  await expect(page.getByLabel("Password")).toBeFocused();
  // Wrong and in focus: the ring has the colour of the border, not that of a field that is fine.
  await expect.poll(() => page.getByLabel("Password").evaluate((field) => getComputedStyle(field).boxShadow.includes(getComputedStyle(field).borderTopColor))).toBe(true);
  await expectNoSeriousAxeFindings(page);
  // The name can be corrected without a reload.
  await page.getByRole("button", { name: "Not you? Use a different username" }).click();
  await expect(page.getByLabel("Username")).toHaveValue("operator");
});

test("a refused address reads how long to wait", async ({ page }) => {
  await signedOut(page);
  const message = "Too many attempts from your address. Try again in 12 minutes.";
  await page.route("**/admin/auth/login", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 429, json: { status: "error", code: "too_many_attempts", message } })
      : route.fallback(),
  );
  await page.goto("/admin/login");
  await page.getByLabel("Username").fill("operator");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText(message)).toBeVisible();
});

test("password reset uses the authentication frame at phone width", async ({ page }) => {
  await signedOut(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/password/reset?token=abc");
  await expect(page.getByRole("heading", { name: "Choose a new password", level: 1 })).toBeVisible();
  await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expectNoSeriousAxeFindings(page);
});

test("an expired reset link hides the form and offers a real link to a new one", async ({ page }) => {
  await signedOut(page);
  await page.route("**/admin/auth/password/reset", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { status: "error", code: "reset_token_invalid", message: "Reset token is invalid or expired" } })
      : route.fallback(),
  );
  await page.goto("/admin/password/reset?token=old");
  await page.getByLabel("New password", { exact: true }).fill("a-long-enough-password");
  await page.getByLabel("Confirm new password").fill("a-long-enough-password");
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByRole("heading", { name: "This link no longer works", level: 1 })).toBeVisible();
  await expect(page.getByText(/reset link has expired/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Reset password" })).toHaveCount(0);
  await page.getByRole("link", { name: "Request a new link" }).click();
  await expect(page).toHaveURL(/\/admin\/login\?reset=1$/);
  await expect(page.getByRole("heading", { name: "Reset password", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send reset link" })).toBeVisible();
});

test("a deep link signed out returns to the same page after sign-in", async ({ page }) => {
  await signedOut(page);
  await page.goto("/admin/hosts/12?tab=sync#log");
  await expect(page).toHaveURL(/\/admin\/login\?next=%2Fhosts%2F12%3Ftab%3Dsync%23log$/);
});

for (const theme of ["light", "dark", "system"] as const) {
  for (const width of [320, 390, 768, 1440, 1920]) {
    test(`authentication frame reflows ${theme} ${width}`, async ({ page }, testInfo) => {
      await signedOut(page);
      await page.setViewportSize({ width, height: width === 768 ? 1024 : width === 1920 ? 1080 : 900 });
      await page.emulateMedia({ colorScheme: theme === "light" ? "light" : "dark", reducedMotion: "reduce" });
      await page.addInitScript((value) => localStorage.setItem("codex.theme", value), theme);
      for (const path of ["/admin/login", "/admin/password/reset?token=fixture"]) {
        await page.goto(path);
        await expect(page.locator("main h1")).toHaveCount(1);
        await expect(page.getByText("Codex Orchestrator", { exact: true })).toHaveCount(1);
        expect(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        if (width === 320) {
          const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
          expect(axe.violations).toEqual([]);
        }
        if ([390, 1440].includes(width) && theme !== "system") {
          await page.screenshot({ path: testInfo.outputPath(`${path.split("/").at(-1)?.split("?")[0]}-${theme}-${width}.png`), fullPage: true });
        }
      }
    });
  }
}
