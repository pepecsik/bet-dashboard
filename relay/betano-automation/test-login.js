// Login-only smoke test -- connects to the exact same CDP-attached betano
// Chrome profile driver.js uses, navigates to the fixtures list, dismisses
// the marketing/session-timer popups, and runs ensureLoggedIn(). Uses
// driver.js's own real functions directly (no duplicated logic), so this
// is a true test of the actual login/overlay-dismissal code, not a
// separate copy that could drift from it.
//
// Never touches the placement queue, Stagehand/OpenAI, or bet
// building/placement -- safe to run any time without risking a real bet.
//
// Run on the Mac (same machine/profile as driver.js): node test-login.js
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import {
  CDP_URL as FALLBACK_CDP_URL,
  gotoFixturesList,
  dismissMarketingPopup,
  dismissSessionTimer,
  dismissCookieBanner,
  ensureLoggedIn,
} from "./driver.js";

const execFileAsync = promisify(execFile);
const BROWSER_PROFILE = process.env.BETANO_BROWSER_PROFILE || "betano";

// Same "openclaw browser start" resolution poll.js already does before
// every real driver.js run -- the betano profile's CDP port is confirmed
// live to drift (see README.md), so asking it fresh here too, rather than
// falling back to driver.js's static default, avoids the exact manual
// port-hunting/"start the browser first" step this test otherwise forces
// on whoever runs it.
async function resolveCdpUrl() {
  let stdout;
  try {
    const result = await execFileAsync("openclaw", ["browser", "start", "--browser-profile", BROWSER_PROFILE, "--json"], { timeout: 20000 });
    stdout = result.stdout;
  } catch (err) {
    console.warn(`[test-login] "openclaw browser start" failed (${err.message}) -- falling back to ${FALLBACK_CDP_URL}.`);
    return FALLBACK_CDP_URL;
  }
  let status;
  try {
    status = JSON.parse(stdout);
  } catch {
    console.warn(`[test-login] "openclaw browser start" returned unparseable output -- falling back to ${FALLBACK_CDP_URL}.`);
    return FALLBACK_CDP_URL;
  }
  if (!status.running || !status.cdpReady || !status.cdpPort) {
    console.warn(`[test-login] Browser start reported not ready (${JSON.stringify(status)}) -- falling back to ${FALLBACK_CDP_URL}.`);
    return FALLBACK_CDP_URL;
  }
  return `http://127.0.0.1:${status.cdpPort}`;
}

async function main() {
  const cdpUrl = await resolveCdpUrl();
  console.log(`[test-login] Connecting to betano profile at ${cdpUrl} ...`);
  const browser = await chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0];
  if (!context) throw new Error(`No browser context found at ${cdpUrl} -- is the betano profile actually running?`);
  const page = await context.newPage();
  try {
    await gotoFixturesList(page);
    await dismissMarketingPopup(page, "test-login: after gotoFixturesList");
    await dismissSessionTimer(page, "test-login: after gotoFixturesList");
    await dismissCookieBanner(page, "test-login: after gotoFixturesList");
    const loginWasNeeded = await ensureLoggedIn(page);
    console.log(
      loginWasNeeded
        ? "[test-login] PASS -- was logged out, automatic recovery via saved credentials succeeded."
        : "[test-login] PASS -- already logged in, nothing to recover."
    );
  } finally {
    // Only the tab, never the browser itself -- it's the same persistent
    // profile driver.js reconnects to for every real run.
    await page.close().catch(() => {});
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("[test-login] FAILED:", err.message);
  process.exit(1);
});
