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
import { chromium } from "playwright";
import {
  CDP_URL,
  gotoFixturesList,
  dismissMarketingPopup,
  dismissSessionTimer,
  ensureLoggedIn,
} from "./driver.js";

async function main() {
  console.log(`[test-login] Connecting to betano profile at ${CDP_URL} ...`);
  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0];
  if (!context) throw new Error(`No browser context found at ${CDP_URL} -- is the betano profile actually running?`);
  const page = await context.newPage();
  try {
    await gotoFixturesList(page);
    await dismissMarketingPopup(page, "test-login: after gotoFixturesList");
    await dismissSessionTimer(page, "test-login: after gotoFixturesList");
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
