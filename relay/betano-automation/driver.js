// Drives a real Betano bet build for whichever player is next in the
// relay's placement queue -- BOTH of their bets (Bet 1 then Bet 2, this
// product's actual two-bet-per-player structure). Builds each bet, sends
// Winston a Telegram screenshot for his records, then places it for real
// immediately -- no approval step (removed 2026-10-21, Winston's own
// explicit decision, after two clean matchweeks running the manual
// Approve/Reject flow). Uses the ordered plan from
// ../betanoPlan.js and the page structure documented in
// ../BETANO_RECON.md. Runs on the Mac, invoked as `node driver.js` -- no
// player arg, it claims /betfair-place-request/next the same way the
// retired Betfair driver did, so there needs to be an actual pending
// request first (the app's "place bet" button, or POST
// /betfair-place-request manually).
//
// This is Winston's OWN, ID-verified Betano account -- no VPN, no
// third-party account access question, unlike the retired Betfair attempt.
// Connects to an already-running "betano" browser profile via CDP
// (chromium.connectOverCDP), the same architecture that ended up working
// for Betfair after a lot of real live debugging -- applying everything
// learned there as a starting point this time, rather than rediscovering
// each bug again:
// - Deterministic Playwright locators do essentially everything; Stagehand
//   is wired in ONLY as a narrow, logged, VERIFIED fallback for the exact
//   step that fails, never for open-ended planning or for reproducing a
//   literal URL (confirmed live, twice, on Betfair: LLMs are not reliable
//   for verbatim string reproduction no matter how explicit the
//   instruction -- known URLs are always navigated to deterministically).
// - Stagehand is bound to driver.js's own real page explicitly via
//   getStagehandPage(), not left to whichever tab context.pages() returns
//   first -- confirmed live on Betfair that leaving this implicit silently
//   acted on a leftover tab instead.
// - Every claimed-successful action (a click, a clear) is verified against
//   the real page state afterward, never trusted just because it didn't
//   throw -- confirmed live on Betfair that a "successful" click can
//   silently do nothing (a toggle-off from stale state) or a "successful"
//   AI fallback call can silently not add anything.
// - Never resize this profile's viewport once loaded, per BETANO_RECON.md's
//   own gotcha (breaks the floating betslip's positioning and isn't fixed
//   by anything short of a reload).
//
// IMPORTANT -- selector accuracy: most locators below come directly from a
// real, careful recon pass (BETANO_RECON.md), but a few specific ones
// (marked UNVERIFIED below) couldn't be pinned down from that recon alone
// and need live confirmation on the first real run -- flagged explicitly
// rather than presented as certain.

import { chromium } from "playwright";
import { Stagehand } from "@browserbasehq/stagehand";
import sharp from "sharp";
import { buildBetPlan } from "../betanoPlan.js";

const RELAY_URL = process.env.RELAY_URL || "https://bet-dashboard-relay.onrender.com";
// The "betano" browser profile must already be running with this CDP port
// open before driver.js runs -- this script connects to it, it doesn't
// start it. Port UNVERIFIED against whatever OpenClaw actually assigns the
// betano profile -- confirm and override via env var if different.
const CDP_URL = process.env.BETANO_CDP_URL || "http://127.0.0.1:8093";
// Confirmed live (2026-09-24): OpenClaw's own message tool refuses to
// attach a local file unless it's under one of two specific allowed
// roots (its own state/media directory, or the calling agent's workspace
// directory) -- confirmed by reading the installed package source, not
// guessed. driver.js's own default ("./screenshots", relative to this
// project folder) is neither, so PLACEMENT_MANUAL.md's Telegram hand-off
// fails on every single run until this is pointed somewhere allowed.
// Configurable rather than hardcoded to a specific agent's workspace path
// -- driver.js shouldn't need to know OpenClaw's own directory allowlist
// scheme, just where to put files so whatever's relaying them can reach
// them. Set to an absolute path under the agent's workspace when running
// via OpenClaw, e.g. /Users/winston/.openclaw/workspace-betfair/screenshots.
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || "./screenshots";
// Last-resort hard-stop notification, added 2026-09-24: OpenClaw's own
// agent turn relaying SCREENSHOT_READY/HARDSTOP_SCREENSHOT_READY to
// Telegram is the primary, tested path -- but confirmed live that when
// that turn dies (a recurring OpenAI rate-limit issue this session) right
// as a hard stop happens, Winston gets zero notification at all. The
// failure sits silently until someone manually digs through raw logs.
// Both unset by design (opt-in, not required) -- if either is missing,
// notifyHardStopDirect() below just logs and does nothing, same as
// today's behavior; this is a fallback on top of the existing path, not
// a replacement for it.
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
// Confirmed live (2026-09-25): the plain URL (no query param) lands on
// the "Popular" tab, which shows a shorter date window -- a real Monday
// fixture (Coventry City vs Newcastle United) was missing from it
// entirely, causing a false "bad data" hard-stop for a perfectly valid
// pick. ?bt=matchresult lands on the "Matches -> Match result" tab
// instead, showing a much longer date range (confirmed through 18/10).
// Structurally identical to the plain URL otherwise -- checked
// side-by-side against a known-working fixture (Arsenal vs Leeds): same
// fixture-link text pattern, same row-scoping ancestor depth, same
// "Bet on X with odds Y." button naming. Safe swap, not a workaround.
const EPL_FIXTURES_URL = "https://www.betano.pt/en/sport/soccer/england/premier-league/1/?bt=matchresult";
const POSITION_LABEL = { home: "1", draw: "X", away: "2" };
// Testing lever, opt-in, test-mode only: lets bet 1's full
// build -> screenshot -> approve -> report loop be validated end to end
// without the driver auto-continuing to bet 2 in the same run -- matches
// where the retired Betfair build got stuck (bet 1 worked, never got bet
// 2 fully unstuck), so proving bet 1 solid first, deliberately, rather
// than debugging both at once. No effect on a real (non-test) job --
// stopping a real job after bet 1 would leave bet 2's real money never
// placed while still reporting the job "done."
const STOP_AFTER_FIRST_BET = process.env.STOP_AFTER_FIRST_BET === "1";

class CloudflareChallengeError extends Error {
  constructor(url) { super(`Cloudflare/CAPTCHA challenge at ${url} -- hard stop, needs manual clearing`); this.name = "CloudflareChallengeError"; }
}
class SameMatchConflictError extends Error {
  constructor(matches) { super(`Same match appears in multiple legs: ${matches.join(", ")} -- refusing to build a same-match combo`); this.name = "SameMatchConflictError"; }
}
// Added 2026-10-21 alongside removing the Approve/Reject step: before, an
// unparseable pick (plan.skipped) just got quietly left out of the
// accumulator and logged, since Winston's approval tap was the (imperfect,
// never actually showing `skipped` on the card) backstop. With nothing
// reviewing the bet before it's placed for real, silently placing a
// same-stake bet missing a leg nobody asked for is worse than refusing to
// build it at all -- hard-stop instead, same as any other build failure.
class UnparseableLegError extends Error {
  constructor(label, skipped) {
    super(`${label}: ${skipped.length} leg(s) could not be translated to a Betano market and would have been silently dropped -- refusing to place a partial bet: ${JSON.stringify(skipped)}`);
    this.name = "UnparseableLegError";
  }
}
// Confirmed live (2026-09-28): a real overnight long-delay test's process
// vanished entirely sometime during what was then pollForDecision's
// multi-hour idle wait -- gone from `ps`, no macOS crash report, nothing in
// the unified system log, no uncaught exception ever reached main()'s own
// try/catch (which would have hit the hard-stop path and left a trace). The
// Mac itself never slept (caffeinate confirmed). The leading suspect: Node's
// default behavior since v15 is to terminate the whole process on ANY
// unhandled promise rejection -- and Stagehand/Playwright's own CDP
// connection maintains listeners outside driver.js's own promise chain
// (reconnect logic, websocket events) that could reject asynchronously
// during a long idle sit, with nothing in this file ever able to catch it
// since it's not awaited anywhere here. The specific multi-hour wait this
// was found during no longer exists (approval polling was removed
// 2026-10-21 -- a run now goes straight from build to real placement, no
// idle period at all), but the handler stays: any future silent-crash class
// of bug still benefits from at least leaving a line in whatever captures
// this process's stdout, and there's no cost to keeping it.
process.on("unhandledRejection", (reason) => {
  console.error(`[betano-driver] UNHANDLED REJECTION -- would have silently killed the process under Node's default behavior. Logging and continuing:`, reason);
});
process.on("uncaughtException", (err) => {
  console.error(`[betano-driver] UNCAUGHT EXCEPTION outside the main try/catch -- logging and continuing:`, err);
});

// Thrown when a real BET NOW click can't be verified one way or the other
// -- see placeRealBet()'s own comment for why this must never be guessed
// at or retried. Falls through to main()'s existing hard-stop path (a
// screenshot + direct Telegram notify + NO auto-clear of the queue claim
// for a non-test job, exactly as already designed), not a separate
// handler -- that path already does the right thing here.
class RealPlacementUnverifiedError extends Error {
  constructor(player, label, detail) {
    super(`${player}'s ${label} was approved for REAL placement -- BET NOW was clicked, but the balance change could not be verified afterward (${detail}). DO NOT RETRY. Treat this as unknown/possibly-placed and check the real Betano account manually before doing anything else with this job.`);
    this.name = "RealPlacementUnverifiedError";
  }
}

function assertNotChallenged(page) {
  const url = page.url();
  // No Cloudflare was ever seen against Betano during recon -- this stays a
  // hard stop on general principle (never attempt to click through any
  // anti-bot challenge, on any site), not because one's expected here.
  if (/captcha|challenge|cf-|turnstile/i.test(url)) throw new CloudflareChallengeError(url);
}

// Confirmed live (2026-10-07): with poll.js now running fully unattended
// (see betano-automation/README.md), "logged out" is the single most
// likely failure mode on any given week -- login has never reliably
// survived more than a day, let alone the week between normal weekly
// runs. Thrown only when automatic recovery itself isn't possible or
// doesn't work -- see ensureLoggedIn()/attemptAutoLogin() below for why.
class LoginRequiresManualHelpError extends Error {
  constructor(detail) { super(`Login recovery needs Winston directly -- ${detail}. Never typing or guessing at credentials automatically, same hard line as a Cloudflare challenge (see BETANO_RECON.md section 9's own "hard line" note).`); this.name = "LoginRequiresManualHelpError"; }
}

// Confirmed live (2026-12-15): a promotional "landing modal" -- distinct
// from the already-known marketing bonus popup and session timer -- can
// also be showing at login time, with its OWN "LOGIN" button
// (data-testid="landing-modal-login-button") that collides with the real
// header login button under an unscoped getByRole name query, causing a
// Playwright strict-mode violation (2 elements resolved, neither click
// even attempted) before anything else runs. Per Winston, these
// promotional overlays differ almost every run (different offer, copy,
// layout) -- there's no single stable selector to hardcode the way the
// marketing bonus popup's own close icon was. Two defenses:
//  1. The real login button is now ALWAYS addressed by this one stable,
//     specific selector instead of an ambiguous role+name query --
//     removes the strict-mode violation outright, regardless of whatever
//     else on the page happens to also say "LOGIN".
//  2. dismissUnknownOverlay() below, tried before every login attempt in
//     case a promo overlay is also physically intercepting clicks (like
//     the marketing popup does) -- Escape first, then a handful of common
//     close-button patterns. Best-effort and never throws; (1) above is
//     the actual fix for the specific error seen live, this is extra
//     insurance for whatever the NEXT promo happens to look like.
const LOGIN_BUTTON_SELECTOR = '[data-qa="login-button"]';

// Confirmed live (2026-12-15): the login modal's own submit button's
// *accessible name* changed to "LOGIN" -- the code used to look for
// accessible name "submit", which no longer matches anything, so the
// click just waited out the full default actionability timeout for an
// element that was never going to appear under that name (not a timing/
// race issue -- Playwright already auto-waits; there was simply nothing
// to find). Confirmed directly from the real DOM: the button's
// `data-qa="submit"` attribute is unchanged and was always the more
// durable thing to key off -- almost certainly how the old selector got
// written in the first place (data-qa="submit" mistaken for the
// accessible name in devtools). Switching to this stable attribute
// decouples the selector from visible text entirely, so a future copy
// change (back to "Submit", or a translation) can't break it again the
// same way.
const SUBMIT_BUTTON_SELECTOR = 'button[data-qa="submit"]';

// Confirmed live (2026-12-15): a OneTrust-based cookie-consent banner
// (#onetrust-reject-all-handler -- a fixed, non-randomized ID, standard
// across any OneTrust deployment, not guessed) now appears somewhere in
// the login flow -- not previously seen anywhere in this project's
// history. Didn't actually overlap or block the login modal in the one
// state it was observed in, but added defensively, same idempotent
// no-op pattern as the other popup-dismiss helpers below, in case a
// future state has it intercepting clicks the way the marketing popup
// once did.
async function dismissCookieBanner(page, context = "unspecified") {
  const reject = page.locator("#onetrust-reject-all-handler");
  const visible = await reject.isVisible().catch(() => false);
  console.log(`[betano-driver] popup-check (cookie-banner) [${context}] at ${new Date().toISOString()}: ${visible ? "VISIBLE -- dismissing" : "not visible"}`);
  if (!visible) return;
  await reject.click({ timeout: 5000 }).catch(() => {});
}

async function dismissUnknownOverlay(page, context = "unspecified") {
  await page.keyboard.press("Escape").catch(() => {});
  const closeSelectors = [
    '[aria-label="Close" i]',
    '[aria-label*="close" i]',
    'button[data-testid*="close" i]',
    'button[class*="close" i]',
    'button:has-text("✕")',
    'button:has-text("×")',
  ];
  for (const sel of closeSelectors) {
    const btn = page.locator(sel).first();
    const visible = await btn.isVisible().catch(() => false);
    if (!visible) continue;
    console.log(`[betano-driver] dismissUnknownOverlay [${context}]: "${sel}" visible -- clicking.`);
    await btn.click({ timeout: 2000 }).catch(() => {});
  }
}

// Automated login recovery -- confirmed safe and fully documented live
// (BETANO_RECON.md section 9): Chrome's own saved-credential autofill
// does the actual work here. This only ever clicks pre-filled buttons --
// it never types a credential, and it never reads what either field's
// value actually IS, only whether one exists (a boolean length check
// evaluated inside the browser context, never returned to or logged by
// this process). Confirmed live: an accessibility-tree snapshot of the
// password field exposes its real plaintext value regardless of visual
// masking -- that's exactly how a real password once ended up in a
// session transcript -- so this deliberately never snapshots that field,
// only ever addresses it by role+name directly.
//
// If the form doesn't arrive fully pre-filled (no saved credentials, a
// 2FA prompt, a "confirm it's you" challenge, anything unusual), this
// hard-stops immediately rather than guessing or waiting to see what
// happens -- same hard line as a Cloudflare challenge, needs Winston
// directly.
async function attemptAutoLogin(page) {
  await dismissMarketingPopup(page, "attemptAutoLogin: before clicking LOGIN");
  await dismissSessionTimer(page, "attemptAutoLogin: before clicking LOGIN");
  await dismissCookieBanner(page, "attemptAutoLogin: before clicking LOGIN");
  await dismissUnknownOverlay(page, "attemptAutoLogin: before clicking LOGIN");
  await page.locator(LOGIN_BUTTON_SELECTOR).click();
  const frame = page.frameLocator("#iframe-modal iframe[src*='myaccount/login']");
  const usernameBox = frame.getByRole("textbox", { name: "username" });
  const passwordBox = frame.getByRole("textbox", { name: "Password" });
  await usernameBox.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  // Confirmed live (2027-01-01), two separate real hard stops (Sjaak,
  // Pepe) that both turned out to be false positives: the hard-stop
  // screenshot for each one clearly showed both fields already correctly
  // filled at the moment it was captured. Root cause was this check
  // reading .value exactly once, immediately after the field becomes
  // visible -- with no gap for the browser's saved-credential autofill to
  // actually finish writing into it. Same race class already documented
  // and fixed one step later in this very function (see the comment
  // above the post-submit re-check below), just never applied here.
  // Polls instead of a single instant read, same shape as
  // clickAndVerifyLeg()'s own poll for the identical reason -- a
  // genuinely-missing-credentials case still hard-stops exactly as
  // before, just only after this whole window has elapsed with both
  // fields still empty, not on the first unlucky instant.
  const fillDeadline = Date.now() + 3000;
  let usernameFilled = false;
  let passwordFilled = false;
  while (Date.now() < fillDeadline) {
    usernameFilled = await usernameBox.evaluate((el) => el.value.length > 0).catch(() => false);
    passwordFilled = await passwordBox.evaluate((el) => el.value.length > 0).catch(() => false);
    if (usernameFilled && passwordFilled) break;
    await page.waitForTimeout(250);
  }
  if (!usernameFilled || !passwordFilled) {
    throw new LoginRequiresManualHelpError("the login form appeared without both fields pre-filled by saved credentials");
  }
  await frame.locator(SUBMIT_BUTTON_SELECTOR).click();
  // Confirmed live (BETANO_RECON.md section 9): an immediate post-click
  // state read races false, catching the page mid-hydration before auth
  // has actually resolved -- a short wait first, then re-navigate and
  // re-check, not a bespoke race-prone check.
  await page.waitForTimeout(2000);
  await gotoFixturesList(page);
  const stillLoggedOut = await page.locator(LOGIN_BUTTON_SELECTOR).isVisible().catch(() => false);
  if (stillLoggedOut) throw new LoginRequiresManualHelpError("submitted the pre-filled form, but the profile still shows logged out afterward");
}

// Checked once, right after navigating to the fixtures list, before
// anything else. A no-op (returns immediately) if already logged in --
// only attempts recovery when the LOGIN button is actually showing.
// Returns whether login actually had to run this time -- used as hard-stop
// diagnostic context (see warmUpAccountBalance's comment: this turned out
// NOT to correlate with the balance-selector race, but it's cheap to keep
// logging so that's a measured conclusion, not an assumption, the next
// time this gets looked at).
async function ensureLoggedIn(page) {
  const loggedOut = await page.locator(LOGIN_BUTTON_SELECTOR).isVisible().catch(() => false);
  if (!loggedOut) return false;
  console.log(`[betano-driver] Not logged in -- attempting automatic recovery via saved-credential autofill.`);
  await attemptAutoLogin(page);
  console.log(`[betano-driver] Automatic login recovery succeeded.`);
  return true;
}

function escapeRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// Confirmed live (2026-09-23): waitUntil: "networkidle" never resolves on
// Betano within its 30s timeout, even on a page that's fully loaded and
// completely usable -- independently verified via a real browser check,
// not assumed from the timeout error alone. Betano almost certainly keeps
// some background traffic running continuously (live-odds polling,
// analytics), which "networkidle" (500ms of zero network activity) can
// never satisfy on this kind of page. Using "domcontentloaded" instead,
// paired with an explicit wait for a real, meaningful element -- a
// reliable substitute for "is this page actually usable yet."
async function gotoFixturesList(page) {
  await page.goto(EPL_FIXTURES_URL, { waitUntil: "domcontentloaded" });
  assertNotChallenged(page);
  await page.getByRole("button", { name: /^Bet on 1 with odds/i }).first().waitFor({ state: "visible" });
}

async function gotoMatchPage(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  assertNotChallenged(page);
  await page.getByText("Match Result", { exact: true }).first().waitFor({ state: "visible" });
  // The marketing popup was only ever confirmed live on a fresh tab's
  // first navigation (see dismissMarketingPopup below), but it's cheap
  // and idempotent to check here too (no-ops instantly if not present) --
  // real runs after that fix still saw it reappear, and match-page
  // navigation is the other place a fresh page load could plausibly
  // retrigger it. Defensive, not yet confirmed as the actual explanation.
  await dismissMarketingPopup(page, "gotoMatchPage");
  await dismissSessionTimer(page, "gotoMatchPage");
}

// Confirmed live (2026-09-24): Betano shows a dismissible "Available
// bonus" marketing popup (a modal wrapping an iframe pointing at
// /en/myaccount/marketingbonus) on every fresh browser tab -- exactly the
// "bonus/deposit popup" Winston already knew to dismiss with the X by
// hand during manual login. driver.js opens a brand-new tab every run
// (context.newPage()), which triggers this popup every single time, and
// nothing dismissed it before this fix. The modal physically intercepts
// pointer events (esc-close:false, bg-close:false -- can't be dismissed
// via Escape or a background click) and was the real root cause behind
// repeated click/stake-fill failures previously misattributed to other
// things (row-scoping, debounce timing) -- proved by reproducing the
// exact same 6-leg build + stake fill sequence twice on a genuinely fresh
// tab: it hard-timed-out at 30s with the modal up, then worked cleanly
// once the modal was dismissed first. Called once, right after the
// initial fixtures-list navigation, before building any bets -- doesn't
// reappear within the same tab/session once dismissed.
// `context` is a short label identifying which call site this is --
// added 2026-09-25 as diagnostic instrumentation after an extensive live
// investigation (6 navigations, a 5-minute idle wait, and 4 targeted
// fillStake/clearBetslip repros, all with dedicated betslip sizes) failed
// to reproduce the popup's reappearance in isolation on demand. Winston
// has watched it happen live in real runs, so the plan now is to log
// every check (visible or not, with a timestamp and where in the flow it
// happened) and correlate against his own real-time observation on the
// next real job, rather than keep chasing an isolated repro.
async function dismissMarketingPopup(page, context = "unspecified") {
  const modal = page.locator("#iframe-modal");
  const visible = await modal.isVisible().catch(() => false);
  console.log(`[betano-driver] popup-check (marketing) [${context}] at ${new Date().toISOString()}: ${visible ? "VISIBLE -- dismissing" : "not visible"}`);
  if (!visible) return;
  const bonusFrame = page.frameLocator("#iframe-modal iframe[src*='marketingbonus']");
  await bonusFrame.locator('img[alt="header header-times"]').click({ timeout: 5000 }).catch(() => {});
  await modal.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
}

// Confirmed live (2026-09-24), real selector from a real specimen (see
// BETANO_RECON.md section 10): a periodic responsible-gambling "Session
// Timer" popup (data-test-id="session-timer-v3", a plain
// <button>CONTINUE</button> inside it, no aria-label needed) with a live
// countdown to auto-logout -- confirmed to actually cause a real logout
// when the countdown expired before it got dismissed. Click immediately
// on detection, no delay -- the countdown can be down to a handful of
// seconds by the time it's even noticed. Idempotent no-op if not present,
// same pattern as dismissMarketingPopup.
async function dismissSessionTimer(page, context = "unspecified") {
  const timer = page.locator('[data-test-id="session-timer-v3"]');
  const visible = await timer.isVisible().catch(() => false);
  console.log(`[betano-driver] popup-check (session-timer) [${context}] at ${new Date().toISOString()}: ${visible ? "VISIBLE -- dismissing" : "not visible"}`);
  if (!visible) return;
  await timer.getByRole("button", { name: "CONTINUE" }).click({ timeout: 5000 }).catch(() => {});
}

// Ground truth for "what does Betano itself think is selected right now" --
// never trust a click's own success/no-error as proof it worked. Scoped to
// the floating betslip widget specifically (`.bet-slip-container`), per
// BETANO_RECON.md section 3 -- it's position:fixed and won't composite into
// an ordinary page screenshot correctly, and isn't part of normal page
// flow, so reading its actual text content directly is the reliable way to
// check it, same idea as Betfair's betslipSnapshot() but scoped by
// selector instead of walking up from a text match (Betano's own DOM
// structure for this wasn't fully mapped in recon).
async function betslipSnapshot(page) {
  return await page.locator(".bet-slip-container").innerText({ timeout: 5000 }).catch((e) => `<error: ${e.message}>`);
}

// Confirmed live (2026-09-25), found directly from the code rather than
// another live repro -- Winston watched "1-3" get correctly added, then
// watched the driver go back and add a second, wrong pick for the same
// match, which is exactly the fingerprint of this bug: for Correct
// Score, executeMatchPagePick builds the button locator from a
// space-formatted scoreline ("2-1" -> "2 - 1", matching how it's
// actually displayed) but passes the raw, unformatted step.selection
// ("2-1") to clickAndVerifyLeg/withAiFallback for verification. Every
// real betslip snapshot throughout this whole investigation shows
// scorelines WITH spaces ("1 - 0", "1 - 3") -- so `snapshot.includes("1-3")`
// could never match, no matter what actually happened on screen. This
// guaranteed a false failure on every Correct Score leg's verification,
// regardless of whether the click genuinely worked -- explaining why
// this specific market kept failing even after the popup, timing, and
// scoping bugs were each fixed in turn. Normalizing dash-spacing here,
// at the comparison itself, rather than hunting down every call site
// that might pass either format.
function selectionAppearsIn(snapshot, selection) {
  if (selection === "The Draw") return snapshot.includes("Draw") || / X /.test(snapshot);
  const normalize = (s) => s.replace(/(\d)\s*-\s*(\d)/g, "$1-$2");
  return normalize(snapshot).includes(normalize(selection));
}

// Confirmed live (2026-09-24): .first() correctly targets the top-level
// clear-all button, not a per-leg one -- verified directly against a real
// 2-leg betslip: 3 elements match this locator (element #0 has no
// kb-trash-button/data-v- scoping and sits above the leg rows; #1 and #2
// share that scoping and sit at each leg's own row), and clicking
// .first() made .bet-slip-container disappear from the DOM entirely --
// not just drop to one leg. So "the container itself is gone" is the
// real, confirmed signal of a genuine clear, matching betslipSnapshot's
// own <error> fallback when the locator can't resolve at all.
//
// What was actually broken: this used to run right after
// pollForDecision's multi-minute idle wait -- the same kind of idle
// window that already let the Session Timer popup intercept clicks and
// wipe a session earlier this session -- with no popup dismissal before
// the click, and a silent .catch(() => {}) that swallowed any click
// failure without a trace. A popup blocking this exact click, unlogged,
// is the leading explanation for bet 1's legs surviving into bet 2's
// build.
//
// Fixed: dismiss both popups first, then retry the clear (dismissing
// again each attempt) up to 3 times, verifying via the real confirmed
// signal each time instead of a single silent click. Hard stops if it
// still isn't empty after that -- building bet 2 on top of bet 1's
// leftover legs is worse than stopping and asking for help.
// stagehand/fallbackLog are optional -- when omitted, behaves exactly as
// before (3 deterministic attempts, then hard-stop). When provided, adds
// ONE narrow AI-assisted attempt after the deterministic retries exhaust,
// before ever hard-stopping -- same "logged, verified, last resort" shape
// as withAiFallback's own leg-picking fallback, not a general safety net.
// Added 2026-10-10: a real bet 2 was lost specifically because a NEW,
// never-before-seen confirmation panel (see placeRealBet's own comment)
// blocked clearBetslip's deterministic click, and nothing could dismiss
// something it had no selector for. An AI fallback, scoped to exactly
// "find and dismiss whatever's blocking this," is a reasonable answer to
// that specific class of problem -- an unknown, one-off UI element --
// without turning this into open-ended AI-driven exploration anywhere
// else in the file.
async function clearBetslip(page, stagehand, fallbackLog) {
  const snapshot = await betslipSnapshot(page);
  if (!snapshot || /^<error/.test(snapshot)) return; // no betslip container at all yet -- nothing to clear
  for (let attempt = 1; attempt <= 3; attempt++) {
    const beforeCount = await page.locator(".bet-slip-container").count();
    await dismissMarketingPopup(page, `clearBetslip attempt ${attempt}`);
    await dismissSessionTimer(page, `clearBetslip attempt ${attempt}`);
    await page.locator(".bet-slip-container").getByRole("button", { name: "Remove selections" }).first().click({ timeout: 5000 }).catch((err) => {
      console.warn(`[betano-driver] clearBetslip attempt ${attempt}: clear-click failed -- ${err.message}`);
    });
    // Root-caused, confirmed live (2026-09-25), via two fully-instrumented
    // isolated repros (main-frame navigation, new-tab/window creation, CDP
    // target creation, and raw network Document requests all tracked --
    // zero signal of any reload or navigation) plus per-attempt container
    // counts pulled from a real failing run: the click mechanism itself
    // works fine. The bug was in *this function's own success detection*
    // -- betslipSnapshot()'s .innerText() read was racing against the
    // click's own DOM removal, so an attempt that had already genuinely
    // succeeded (container count already 0) still got logged as "still
    // present" because the text read caught a stale moment just before
    // removal completed. Real data from one run: attempt 3 went
    // count 1 -> 0 (a real, immediate success) but the old text-based
    // check still reported failure.
    //
    // Fixed by trusting a polled container count instead -- same
    // debounce-style pattern as fillStake/clickAndVerifyLeg elsewhere in
    // this file, not a single racy read right after a UI action.
    const deadline = Date.now() + 2000;
    let afterCount = beforeCount;
    while (Date.now() < deadline) {
      afterCount = await page.locator(".bet-slip-container").count();
      if (afterCount === 0) return; // container genuinely gone -- confirmed clear
      await page.waitForTimeout(150);
    }
    console.warn(`[betano-driver] clearBetslip attempt ${attempt}: betslip still present after clearing (container count before=${beforeCount}, after=${afterCount})`);
  }

  // Last resort before hard-stopping -- narrow, logged, verified, exactly
  // the withAiFallback pattern used for leg-picking. Never trusts the AI's
  // own claim of success: re-checks the container count deterministically
  // (polled, not a single read) before deciding whether this actually
  // worked.
  if (stagehand) {
    console.warn(`[betano-driver] clearBetslip: 3 deterministic attempts exhausted -- trying one AI-assisted dismiss before giving up.`);
    try {
      const before = { ...stagehand.metrics };
      await stagehand.page.act("Close or dismiss any confirmation panel, popup, or overlay that might be blocking the betslip's 'Remove selections' button -- for example a 'bet placed successfully' panel with a CLOSE button. Then click 'Remove selections' to clear the betslip if it's not already empty.");
      const after = { ...stagehand.metrics };
      if (fallbackLog) fallbackLog.push({ description: "clearBetslip AI-assisted dismiss", at: new Date().toISOString(), metricsBefore: before, metricsAfter: after, metrics: metricsDelta(before, after) });
    } catch (err) {
      console.warn(`[betano-driver] clearBetslip: AI-assisted dismiss attempt itself failed -- ${err.message}`);
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if ((await page.locator(".bet-slip-container").count()) === 0) {
        console.log(`[betano-driver] clearBetslip: AI-assisted dismiss resolved it -- betslip genuinely clear now.`);
        return;
      }
      await page.waitForTimeout(150);
    }
    console.warn(`[betano-driver] clearBetslip: AI-assisted dismiss did not resolve it either.`);
  }

  // Diagnostic added 2026-09-24: live investigation ruled out .first()
  // targeting the wrong button, popup interception, AND (on the first
  // real occurrence of this exact diagnostic) DOM duplication (1
  // element found, not 2) -- all three original theories exhausted.
  // Logging the real count (now with the per-attempt history above too)
  // and the page URL right before hard-stopping, for whatever theory
  // comes next.
  const containerCount = await page.locator(".bet-slip-container").count();
  console.error(`[betano-driver] clearBetslip diagnostic: ${containerCount} .bet-slip-container element(s) found in the DOM at hard-stop time (page URL: ${page.url()}).`);
  throw new Error(`clearBetslip: betslip still not empty after 3 attempts${stagehand ? " plus an AI-assisted dismiss" : ""} (${containerCount} .bet-slip-container element(s) found) -- refusing to build bet on top of it`);
}

// Scans the EPL fixtures list once and returns a map keyed by "Home vs Away"
// -> { href, link, positionButtons } for every match this player's plan
// needs, built once per bet and reused for every list-pick AND to get each
// match-page href (never guessed/reconstructed from team names -- per
// BETANO_RECON.md, Betano silently 302-redirects some slugs).
//
// Row-scoping fix, confirmed live (2026-09-23): the nearest-tr/li/div-
// ancestor heuristic borrowed from Betfair was wrong on two counts here --
// it stopped one level too shallow (Betano's fixtures list has no
// <tr>/<li> at all, so the link's immediate parent is already a plain
// div, matching the filter one level before the real row wrapper that
// actually holds the price controls), and it implicitly assumed native
// <button> tags, when Betano's price controls are actually
// `<div role="button">` (confirmed via the real accessibility tree --
// Playwright's getByRole("button", ...) still matches these fine, since
// it's role-based, but any tag-based DOM probing silently misses them).
// Fixed depth-agnostically: instead of a fixed ancestor depth/tag list,
// walk up from the link until the ancestor's subtree actually contains a
// role="button" descendant -- won't break if some other part of the site
// (e.g. live vs upcoming fixtures) nests things one level differently.
async function buildFixtureIndex(page, matchesNeeded) {
  await gotoFixturesList(page);

  const index = {};
  for (const { match, homeTeam, awayTeam } of matchesNeeded) {
    try {
      const link = page.getByRole("link", { name: new RegExp(`${escapeRegex(homeTeam)}.*${escapeRegex(awayTeam)}`, "i") }).first();
      const href = await link.getAttribute("href");
      const row = link.locator('xpath=ancestor::*[.//*[@role="button"]][1]');
      index[match] = { href, row };
    } catch (err) {
      if (err instanceof CloudflareChallengeError) throw err;
      // Isolated per match, on purpose -- same lesson as Betfair's build:
      // one match's lookup failure must not abort every other match's
      // already-working lookup too.
      index[match] = null;
    }
  }
  return index;
}

// Confirmed live (2026-09-24), precisely, via a controlled single-click
// repro: Betano's price buttons are genuine toggles, same as Betfair's --
// clicking an already-selected button removes it. The retry loop this
// used to have was unsafe by construction as a result: an immediate
// post-click snapshot read can race ahead of the real re-render and
// report "not found" even when the click actually landed (confirmed:
// present at +0ms only as a stale pre-render read, gone from +100ms
// onward once toggled again) -- attempt 2 would then click the SAME
// button again, toggling OFF the leg attempt 1 had already correctly
// added, and the final check would then (accurately, by that point)
// report failure. This fully explained the recurring "AI fallback
// reported success but the leg never landed" pattern across several
// different legs -- not scattered misclicks, one systematic bug: a
// button whose real name is nested inside/near the row.
//
// Fixed the same way as fillStake's own debounce race: poll for up to 2s
// before ever deciding the click didn't register, instead of a single
// immediate check -- and never click the (toggle) button a second time
// just because a check raced ahead of the DOM.
async function clickAndVerifyLeg(page, button, matchLabel, selection) {
  await button.click();
  assertNotChallenged(page);
  // Widened 2s -> 4s, confirmed live (2026-09-25): a real click actually
  // succeeded, but this poll gave up just before the leg registered on a
  // heavier, 7-leg betslip -- the false failure then triggered an
  // unnecessary AI fallback, which added its own, different (wrong)
  // Correct Score pick for the same match, since it had no way to know
  // the deterministic click had already worked. Betano correctly refused
  // to combine two Correct Score picks for one fixture, and the driver
  // correctly hard-stopped on that mismatch -- but for the wrong reason,
  // caused entirely by this poll window being too tight for a
  // larger/more complex betslip re-render. More margin, same pattern.
  const deadline = Date.now() + 4000;
  let snapshot = "";
  while (Date.now() < deadline) {
    snapshot = await betslipSnapshot(page);
    if (selectionAppearsIn(snapshot, selection)) return;
    await page.waitForTimeout(150);
  }
  throw new Error(`Click for ${matchLabel} ("${selection}") didn't add a leg to the betslip after 4s -- betslip shows: "${snapshot}"`);
}

async function executeListPick(page, step, fixtureEntry) {
  if (!fixtureEntry) throw new Error(`No fixture-index entry for "${step.match}" -- link not found on the fixtures list`);
  const label = POSITION_LABEL[step.position];
  // Full-sentence accessible names on Betano ("Bet on 1 with odds 1.39."),
  // unlike Betfair's price-only buttons -- matched by prefix within the
  // row, not by position index.
  const button = fixtureEntry.row.getByRole("button", { name: new RegExp(`^Bet on ${escapeRegex(label)} with odds`, "i") });
  await clickAndVerifyLeg(page, button, step.match, step.selection);
}

// Scopes to the specific market card containing this heading, per the
// depth-agnostic pattern confirmed live (2026-09-25): walks up from the
// heading text match to the nearest ancestor containing a "SHOW ALL"
// descendant. Betano can render a "SHOW ALL" button per market card
// (Over/Under, Correct Score each have their own) -- an unscoped,
// page-wide search is ambiguous the moment more than one section has one
// rendered, confirmed as the real cause behind "SHOW ALL" expanding the
// wrong section and leaving the target scoreline still hidden. Confirmed
// live and symmetric for both Over/Under and Correct Score (same
// ancestor depth/classes for both) -- always lands on the immediately
// correct card, well before the shared page-wide "markets" container
// (where the count jumps from 1 to several), since XPath's ancestor axis
// in reverse-document-order picks the NEAREST ancestor satisfying the
// predicate, same reasoning as the fixture-row-scoping fix elsewhere in
// this file. Text-based, not role-based -- avoids the native-tag-vs-
// role-attribute mismatch a role-based XPath predicate would hit here.
function marketCardFor(page, headingText) {
  return page.getByText(headingText, { exact: true }).locator(`xpath=ancestor::*[.//*[normalize-space(text())="SHOW ALL"]][1]`);
}

async function executeMatchPagePick(page, step, fixtureEntry) {
  if (!fixtureEntry || !fixtureEntry.href) throw new Error(`No captured href for "${step.match}" -- can't navigate without guessing the URL`);
  const url = new URL(fixtureEntry.href, "https://www.betano.pt").toString();
  await gotoMatchPage(page, url);

  // Root-caused, definitively confirmed live (2026-09-25) -- the real
  // explanation for the entire multi-run "1-3 sometimes works, sometimes
  // doesn't" saga, not a timing race: gotoMatchPage() only dismisses the
  // marketing popup once, right at navigation. Everything after that
  // (expanding Correct Score, clicking SHOW ALL, clicking the actual
  // scoreline) ran with zero further dismissal, even though the popup
  // can reappear mid-interaction -- already handled for list-picks
  // (which dismiss before every leg click) but never applied here. Live
  // proof: found #iframe-modal genuinely visible, watched a real click
  // hang 10+ seconds against it (Playwright's own call log named it as
  // the blocker), dismissed it, and the identical click then succeeded
  // in 129ms. Every earlier fix that widened poll windows was treating
  // this same symptom, not the cause. Dismissing before every click in
  // this function now, not just once at the top.
  if (step.needsExpand) {
    await dismissMarketingPopup(page, "before Correct Score expand");
    await dismissSessionTimer(page, "before Correct Score expand");
    // Correct Score is a collapsed accordion by default -- expand it first.
    // Confirmed live (2026-10-30), root-caused by OpenClaw during a real
    // run: an unscoped getByText("Correct Score", { exact: true }) matches
    // TWO elements whenever the shared Betano account's "My Bets" sidebar
    // (#my-bets-section) is showing another already-open bet that also has
    // a Correct Score leg -- the ambiguous locator throws on .click(),
    // falls through to the AI fallback, which then falsely reports success
    // while the leg never actually lands on the betslip. This is the exact
    // root cause behind the Timbo bet-2 hard-stop/empty-betslip incident.
    // Excluding #my-bets-section's own descendants, same ancestor-based
    // exclusion technique marketCardFor() already uses above, keeps this
    // scoped to the match page's own accordion heading only.
    //
    // Root-caused AGAIN, confirmed live by OpenClaw (2026-11-07): the raw
    // `//*[normalize-space(text())="Correct Score" ...]` XPath above never
    // actually worked -- the heading element has THREE text-node children
    // (empty, "Correct Score", empty), text() returns all of them as a
    // node-set, and normalize-space() applied to a node-set in a predicate
    // implicitly takes only the FIRST node (the empty one). The predicate
    // therefore always evaluated "" === "Correct Score" (false), so this
    // locator has resolved to 0 elements on every real run that needed it
    // since the #my-bets-section fix above landed -- a 30s timeout on the
    // accordion-expand click, every time, regardless of whether a sidebar
    // ambiguity was ever actually present. Confirmed live: the exact XPath
    // above resolves to 0 elements; page.getByText("Correct Score", {exact:
    // true}) on the same page resolves to 1 (or 2, with the sidebar
    // showing). Fixed by starting from the same getByText(...) marketCardFor()
    // already uses successfully elsewhere in this file, then filtering with
    // a `self::*` XPath predicate (tests the matched element itself, not a
    // raw text() node-set) chained off it -- the my-bets-section exclusion
    // logic is unchanged, just applied the way the rest of this file proves
    // actually works. .first() stays as a defensive fallback, not the
    // primary fix, in case more than one element somehow still survives
    // the filter.
    await page.getByText("Correct Score", { exact: true }).locator(`xpath=self::*[not(ancestor::*[@id="my-bets-section"])]`).first().click();
  }

  if (step.market === "Correct Score") {
    const scoreline = step.selection.replace("-", " - "); // "2-1" -> "2 - 1", matching the recon file's documented label format
    const button = page.getByRole("button", { name: new RegExp(`^Bet on ${escapeRegex(scoreline)} with odds`, "i") });
    if ((await button.count()) === 0) {
      // Less-common scorelines are hidden behind a "SHOW ALL" toggle --
      // already documented in BETANO_RECON.md section 2 (same button
      // text as Over/Under's, just below) but never actually wired into
      // this branch. First attempt at this fix used an unscoped,
      // page-wide "SHOW ALL" search -- confirmed live (2026-09-25) to be
      // the wrong fix: with Over/Under's own SHOW ALL also present on
      // the page, an unscoped .first() could click Over/Under's instead
      // of Correct Score's, expanding the wrong section and leaving the
      // target scoreline still hidden -- exactly what Winston watched
      // happen a second time. Scoped to this market's own card now.
      //
      // Root-caused, confirmed live by OpenClaw (2026-11-07) after a real
      // Timbo hard-stop on "3-0" (Arsenal vs Hull City): EVEN scoped to
      // Correct Score's own card, this locator can resolve to TWO SHOW ALL
      // elements, not one -- a Playwright strict-mode violation that
      // .catch(() => {}) was silently swallowing. SHOW ALL then never
      // actually got clicked, the higher scorelines stayed hidden, and the
      // AI fallback had nothing real to click -- exactly the "reported
      // success but the leg never appeared in the betslip" symptom. .first()
      // removes the ambiguity outright, same fix as marketCardFor() itself
      // already applies one level up. The .catch() stays -- still needed
      // for the genuine case where no SHOW ALL exists at all (the scoreline
      // was already visible without expanding).
      await dismissMarketingPopup(page, "before Correct Score SHOW ALL");
      await dismissSessionTimer(page, "before Correct Score SHOW ALL");
      await marketCardFor(page, "Correct Score").getByRole("button", { name: "SHOW ALL" }).first().click().catch(() => {});
    }
    await dismissMarketingPopup(page, "before Correct Score pick click");
    await dismissSessionTimer(page, "before Correct Score pick click");
    await clickAndVerifyLeg(page, button, step.match, step.selection);
    return;
  }

  if (step.market.startsWith("Over/Under")) {
    const m = step.selection.match(/^(Over|Under)\s+(\d+(?:\.\d+)?)$/);
    if (!m) throw new Error(`Unrecognized Over/Under selection format: "${step.selection}"`);
    const [, direction, line] = m;
    const button = page.getByRole("button", { name: new RegExp(`^Bet on ${direction} ${escapeRegex(line)} with odds`, "i") });
    if ((await button.count()) === 0) {
      // Higher goal lines are hidden behind "SHOW ALL" by default, per
      // BETANO_RECON.md (same pattern as Betfair's "Show More"). Scoped
      // to this market's own card -- see marketCardFor()'s comment; an
      // unscoped page-wide search here could equally click Correct
      // Score's SHOW ALL instead of this one, same ambiguity confirmed
      // live for that branch.
      //
      // .first() added proactively (2026-11-07): Correct Score's identical
      // marketCardFor(...).getByRole("button", {name:"SHOW ALL"}) pattern
      // was just confirmed live to sometimes resolve to two elements even
      // within its own scoped card -- no reason to assume this market's
      // card is structurally different, so the same fix applies here
      // before it has a chance to cause the same silent-failure symptom.
      await dismissMarketingPopup(page, "before Over/Under SHOW ALL");
      await dismissSessionTimer(page, "before Over/Under SHOW ALL");
      await marketCardFor(page, "Over/Under Total Goals").getByRole("button", { name: "SHOW ALL" }).first().click();
    }
    await dismissMarketingPopup(page, "before Over/Under pick click");
    await dismissSessionTimer(page, "before Over/Under pick click");
    await clickAndVerifyLeg(page, button, step.match, step.selection);
    return;
  }

  throw new Error(`Unhandled market "${step.market}" in executeMatchPagePick`);
}

// Confirms the betslip actually combined into "Multiple" mode -- per
// BETANO_RECON.md section 4, a same-match conflict doesn't error, it just
// silently forces "Single" (2 legs) or "System" (3+) instead, with no
// combined odds. betanoPlan.js's own conflict check should make this
// unreachable in practice (see its file-level comment), but verifying the
// real on-page state is the only way to be sure Betano agrees.
async function verifyMultiple(page) {
  const multipleRadio = page.getByRole("radio", { name: "Multiple" });
  const checked = await multipleRadio.isChecked().catch(() => false);
  if (checked) return;

  // Confirmed live (2026-09-29): a real hard stop here reported
  // SameMatchConflictError with a betslipSnapshot() that was itself just
  // a locator.innerText timeout ("waiting for locator('.bet-slip-container')")
  // -- .bet-slip-container only exists once a selection has actually been
  // made (BETANO_RECON.md section 3), so that timeout means the betslip
  // was genuinely EMPTY (no leg ever landed), not that a real conflict
  // forced Single/System mode. Those are two completely different failure
  // shapes -- an empty slip points at something wrong earlier in the leg
  // loop or a fresh-profile/session issue, not a same-match pairing -- and
  // mislabeling one as the other sends whoever's debugging it down the
  // wrong path. Checking container presence directly (not just relying on
  // betslipSnapshot's own error text) to tell them apart explicitly.
  const hasContainer = await page.locator(".bet-slip-container").count().catch(() => 0);
  if (!hasContainer) {
    throw new Error(`Betslip is empty -- .bet-slip-container never appeared, meaning no leg was ever successfully added. Not a same-match conflict (that requires at least one real selection).`);
  }
  const snapshot = await betslipSnapshot(page);
  throw new SameMatchConflictError([`betslip not in Multiple mode -- current state: "${snapshot}"`]);
}

// UNVERIFIED exact selector -- confirm live. BETANO_RECON.md documents
// that Multiple mode has ONE shared stake textbox but doesn't give it a
// specific aria-label the way Betfair's was confirmed (aria-label="Stake").
// Scoped to the betslip container and taking the only textbox in it, which
// should be correct once verifyMultiple() has already confirmed single
// shared-stake mode.
// Betano's own EU number formatting (`.` thousands separator, `,`
// decimal) per BETANO_RECON.md section 5 -- e.g. "2.000,00" -> 2000. Never
// parse these figures as US-formatted numbers.
function parseEuNumber(s) {
  return Number(String(s).replace(/\./g, "").replace(",", "."));
}

// The shared stake box's own label in Multiple mode reads
// "<Combo name> = <leg count> <combined odds>" (e.g. "Double = 1 3.68",
// per BETANO_RECON.md section 3) -- combined odds themselves are NOT
// EU-formatted like the money figures elsewhere on this page (no comma
// decimal), so this deliberately does NOT go through parseEuNumber.
// Never live-verified before now (admin.html has always shown "@ ?" for
// combinedOdds, since nothing captured it) -- returns null rather than
// guessing if the label doesn't match, so a parse miss is visible as a
// missing number rather than a wrong one.
function extractCombinedOdds(snapshot) {
  const match = String(snapshot || "").match(/=\s*\d+\s+([\d.]+)(?:\s*€)?/);
  return match ? Number(match[1]) : null;
}

// Returns the actual potential-return figure, parsed from BET NOW's own
// label ("BET NOW <stake> € Potential winnings <total> €" in Multiple
// mode, per BETANO_RECON.md section 5) -- null if the label doesn't
// contain a recognizable figure, so the caller can decide whether that's
// worth hard-failing over rather than silently reporting a wrong number.
async function fillStake(page, stake) {
  const stakeAmount = Number(stake);
  const stakeBox = page.locator(".bet-slip-container").getByRole("textbox").first();
  await stakeBox.fill(String(stakeAmount));
  // Verified via the BET NOW button's own label, which embeds the live
  // potential-winnings figure once a stake is entered (see
  // BETANO_RECON.md section 5) -- if it still reads as disabled/no amount,
  // the fill didn't register.
  //
  // Polled, not a single immediate check -- confirmed live (2026-09-23),
  // three separate reproductions: Betano debounces the label's
  // recomputation by roughly 300-500ms after the input changes. A single
  // read right after .fill() reliably catches the stale pre-debounce
  // value, which on a run's very first stake entry (empty -> a real
  // number) is the untouched disabled "BET NOW" label -- can never match
  // the regex, a false failure on a fill that actually worked. Polling up
  // to 2s is robust to render/network variance without guessing a fixed
  // sleep length.
  const betNow = page.getByRole("button", { name: /BET NOW/i });
  const pattern = new RegExp(String(stakeAmount).replace(".", "[.,]"));
  const deadline = Date.now() + 2000;
  let label = "";
  while (Date.now() < deadline) {
    label = await betNow.innerText().catch(() => "");
    if (pattern.test(label)) {
      const match = label.match(/Potential winnings\s*([\d.,]+)\s*€/i);
      return match ? parseEuNumber(match[1]) : null;
    }
    await page.waitForTimeout(150);
  }
  throw new Error(`Stake fill for ${stakeAmount} didn't appear to register on BET NOW's label after 2s: "${label}"`);
}

// UNVERIFIED exact selector -- MUST be confirmed live before this is ever
// relied on for a real placement. Account balance shows in the top nav
// next to the DEPOSIT button once logged in (e.g. "28,00 €", EU-formatted
// same as every other monetary figure on this site -- BETANO_RECON.md
// section 9 mentions DEPOSIT/REGISTER-LOGIN as the logged-in/out signal,
// but never pinned down the balance element's own selector, since nobody
// needed to read it until real placement existed. Overridable via env var
// so a live-confirmed selector can be set without another code change.
const BALANCE_SELECTOR = process.env.BETANO_BALANCE_SELECTOR || "[data-test-id='balance']";

// Reads the real account balance -- the ONLY verification method for a
// real placement (Winston's own explicit choice): compare balance before
// vs after a real BET NOW click against (before - stake), rather than
// trusting any on-page "success" confirmation. Nobody has ever seen what
// Betano's real post-placement UI looks like (every prior run was test
// mode, which never reaches this code at all) -- trusting an assumed
// success message would be guessing blind with real money on the line.
async function getAccountBalance(page) {
  const text = await page.locator(BALANCE_SELECTOR).first().innerText({ timeout: 10000 });
  const match = text.match(/([\d.]*\d,\d{2})/);
  if (!match) throw new Error(`Could not parse account balance from "${text}" (selector: ${BALANCE_SELECTOR})`);
  return parseEuNumber(match[1]);
}

// Confirmed live (2026-11-06): getAccountBalance() is never called anywhere
// in this file before placeRealBet() -- the very first time a run ever
// reads BALANCE_SELECTOR is right as real money is about to move. That
// element has been seen taking longer than getAccountBalance()'s own 10s
// timeout to hydrate on its first-ever read this run, then working
// instantly on a retry a few minutes later once the page has settled --
// seen on both a fresh-login run and an already-logged-in run, so login
// freshness isn't the variable, first-ever-read is. Called early, right
// after login, well off the critical path of any real-money click --
// failure here just logs a warning and lets the run continue; placeRealBet's
// own read is still the one that actually throws and hard-stops if the
// balance genuinely can't be read when it matters.
async function warmUpAccountBalance(page) {
  try {
    const balance = await getAccountBalance(page);
    console.log(`[betano-driver] Balance selector warm-up succeeded (€${balance}).`);
  } catch (err) {
    console.warn(`[betano-driver] Balance selector warm-up failed (non-fatal, placeRealBet's own read is the real check):`, err.message);
  }
}

// Clicks the real BET NOW button and verifies the outcome purely via the
// account balance, per Winston's own explicit spec -- no reliance on any
// assumed on-page success/failure message. balanceBefore is read FIRST,
// before the click -- if BALANCE_SELECTOR is wrong or the balance can't be
// parsed, this throws here and the click never happens at all, same
// never-guess discipline as everywhere else real money is involved.
//
// NEVER retries on an unverified result after the click -- a second click
// risks a genuine double placement, strictly worse than stopping and
// asking Winston to check the account manually. An unverified result
// throws RealPlacementUnverifiedError, which falls through to main()'s
// existing hard-stop path: screenshot, direct Telegram notify, and
// (because this is a real, non-test job) NO auto-clear of the queue claim
// -- a human must look at this before anything else touches it.
async function placeRealBet(page, player, label, stake) {
  const balanceBefore = await getAccountBalance(page);
  await dismissMarketingPopup(page, "placeRealBet: before BET NOW click");
  await dismissSessionTimer(page, "placeRealBet: before BET NOW click");
  const betNow = page.getByRole("button", { name: /BET NOW/i });
  await betNow.click();
  console.log(`[betano-driver] ${label}: clicked REAL BET NOW for ${player} (balance before: €${balanceBefore}, stake €${stake}).`);

  const expectedAfter = balanceBefore - Number(stake);
  let lastSeen = balanceBefore;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    lastSeen = await getAccountBalance(page).catch(() => lastSeen);
    if (Math.abs(lastSeen - expectedAfter) < 0.01) {
      console.log(`[betano-driver] ${label}: REAL PLACEMENT VERIFIED for ${player} -- balance went €${balanceBefore} -> €${lastSeen}, matches stake €${stake}.`);
      // Confirmed live (2026-10-10), the first real placement anyone's
      // ever watched succeed: Betano replaces the betslip panel with a
      // "Your bet has been placed successfully" confirmation (bet
      // summary, potential winnings, KEEP/CLOSE buttons) instead of just
      // clearing itself. Nothing here ever accounted for it before now --
      // left sitting open, it's the likely cause of a real bet 2 hard
      // stop ("betslip still not empty after 3 attempts"), since
      // clearBetslip() has no idea this panel exists or how to dismiss
      // it. Best-effort, not a hard requirement: clearBetslip()'s own
      // retry-then-hard-stop is still the real safety net if this click
      // doesn't land for any reason (a changed label, timing, etc.) --
      // never want a failure here to mask a genuinely successful real
      // placement behind a confusing secondary error.
      await page.getByRole("button", { name: "CLOSE" }).click({ timeout: 5000 }).catch((err) => {
        console.error(`[betano-driver] ${label}: couldn't dismiss the post-placement confirmation panel (non-fatal, clearBetslip's own retry/hard-stop is the real safety net):`, err.message);
      });
      return;
    }
  }
  throw new RealPlacementUnverifiedError(player, label, `balance before €${balanceBefore}, expected €${expectedAfter.toFixed(2)} after, last seen €${lastSeen}`);
}

// Winston's own explicit spec: a simple text-only message on a verified
// real placement -- no screenshot needed (unlike the awaiting-confirmation
// hand-off), just plain confirmation it went through. Same never-throw
// discipline as every other direct-notify function in this file.
async function notifyRealPlacementDirect(player, betNumber) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log(`[betano-driver] Direct Telegram notify (real placement) skipped -- TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set.`);
    return;
  }
  const text = `✅ ${player} bet ${betNumber} is successfully placed on Betano.`;
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(JSON.stringify(data));
    console.log(`[betano-driver] Direct Telegram notify (real placement) sent for ${player} bet ${betNumber}.`);
  } catch (err) {
    console.error(`[betano-driver] Direct Telegram notify (real placement) failed:`, err.message);
  }
}

// Final live re-verification, right before ever reporting a build as
// ready for approval -- confirmed live (2026-09-24): a real run reported
// a clean awaiting_confirmation (SCREENSHOT_READY logged, relay payload
// posted) while the actual live betslip had already gone back to empty
// ("You have no open bets at this moment") and the saved screenshot came
// out blank. The relay payload is built from the driver's own in-memory
// `plan` object -- it was never re-checked against the live page at
// report time, so it can go stale (something resets the client-side
// selection state between the last successful click and the report)
// without the driver ever noticing. Harmless in test mode (approving just
// logs "simulating," nothing real happens), but this is exactly the
// failure shape that could let a broken/emptied slip get approved as if
// it were intact in real mode. Throws (caught by main()'s existing
// hard-stop path -- screenshot + relay error report) rather than
// reporting, if the live betslip doesn't actually contain every leg the
// plan expects.
async function verifyBetslipMatchesPlan(page, plan) {
  const snapshot = await betslipSnapshot(page);
  const missing = plan.steps.filter((step) => !selectionAppearsIn(snapshot, step.selection));
  if (missing.length) {
    throw new Error(`Betslip no longer matches the plan right before reporting -- missing ${missing.length} leg(s) (${missing.map((s) => `${s.match}: ${s.selection}`).join(", ")}). Betslip shows: "${snapshot}"`);
  }
}

// Confirmed live (2026-10-30), the Timbo bet-2 incident: a mismatch here
// used to go straight to a hard stop with zero attempt at recovery -- the
// exact failure mode that's actually bitten a real run twice now (the
// original Snackbar hard-stop, and Timbo's Correct Score leg). This is the
// one place Winston asked for self-recovery to actually apply to an
// unattended run, not just when a live OpenClaw session happens to be
// watching. Deliberately scoped to ONLY this check -- never touches
// placeRealBet or anything after it, same "nothing placed yet, safe to
// retry" boundary the self-recovery policy spells out. Never trusts the
// AI's own claim of success: re-runs the exact same verifyBetslipMatchesPlan
// check afterward, the same real source of truth every other check in this
// file already uses -- if it still throws, that error propagates straight
// to main()'s existing hard-stop path, completely unchanged.
async function recoverBetslipMismatch(page, stagehand, plan, mismatchErr, fallbackLog, player, label) {
  console.warn(`[betano-driver] ${label}: betslip mismatch detected -- attempting one AI-assisted recovery before hard-stopping: ${mismatchErr.message}`);

  // Best-effort: recent fixes for similar problems, folded straight into
  // the AI's own instructions rather than building separate relevance-
  // matching logic -- if nothing here is relevant, the model just ignores
  // it. A slow/failed knowledge-log read must never block the recovery
  // attempt itself.
  let knowledgeHint = "";
  try {
    const res = await fetch(`${RELAY_URL}/openclaw-knowledge?limit=5`, { signal: AbortSignal.timeout(5000) });
    const data = await res.json();
    if (data && data.entries && data.entries.length) {
      knowledgeHint = "\n\nRecent similar problems and the fixes that worked:\n" +
        data.entries.map((e) => `- ${e.problem} -> ${e.fix}`).join("\n");
    }
  } catch (err) {
    console.warn(`[betano-driver] ${label}: knowledge-log read failed (non-fatal, continuing without it):`, err.message);
  }

  // Confirmed live (2026-10-30) via OpenClaw's own isolated test, before
  // this was ever trusted on a real run: given an unsatisfiable mismatch
  // (a leg that genuinely can't be found), an earlier, looser version of
  // this prompt ("remove anything wrong") led the AI to clear the WHOLE
  // betslip instead of leaving already-correct legs alone -- the mandatory
  // re-verify below still caught it (threw, hard-stopped normally, no
  // placement risk), but turned a clean "1 leg missing" diagnosis into a
  // confusing "betslip is completely empty" one. Explicitly forbidding
  // removal of anything already correct, so a failed recovery degrades to
  // the same original, legible mismatch instead of a worse one.
  const legList = plan.steps.map((s) => `${s.match}: ${s.selection}`).join("; ");
  const description = `The bet slip should contain exactly these legs: ${legList}. ${mismatchErr.message} Add the missing leg(s) only. Do NOT remove, clear, or touch any leg that is already correctly in the betslip -- if you can't find a specific missing leg, leave everything else exactly as it is and stop rather than clearing anything.${knowledgeHint}`;

  const before = { ...stagehand.metrics };
  await stagehand.page.act(description);
  const after = { ...stagehand.metrics };
  fallbackLog.push({ description, deterministicError: mismatchErr.message, at: new Date().toISOString(), metricsBefore: before, metricsAfter: after, metrics: metricsDelta(before, after) });

  // The ONE real check -- same function, same trust level as everywhere
  // else in this file. A failure here is not swallowed: it propagates
  // straight up to main()'s existing hard-stop path, unchanged.
  await verifyBetslipMatchesPlan(page, plan);

  // Only reached on a verified success -- logged so the same problem is
  // faster to recognize and fix next time, on this run or a future one.
  try {
    await fetch(`${RELAY_URL}/openclaw-knowledge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category: "betslip-mismatch",
        problem: mismatchErr.message,
        fix: `AI-assisted fix via Stagehand: ${description}`,
        context: `${player} ${label}`,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn(`[betano-driver] ${label}: knowledge-log write failed (non-fatal):`, err.message);
  }
  console.log(`[betano-driver] ${label}: betslip mismatch recovered -- continuing without Winston.`);
}

// Confirmed live (2026-09-24): a local file path is useless to the relay
// (a Render service, not on this machine) and to the admin app, and both
// ways tried of handing a screenshot to OpenClaw's Telegram message tool
// directly failed structurally -- a local path is blocked by its own
// directory allowlist, and an inline base64 buffer built via exec gets
// silently truncated to ~10KB (nowhere near a real ~1.3MB base64
// screenshot), sending a corrupt fragment without erroring. Uploading to
// the relay, which is already a live public Node service, and handing
// back a real URL sidesteps both -- the message tool's own fetch
// mechanism is built to handle remote URLs as the primary case. This is
// deliberately best-effort: returns null (not a throw) on any failure, so
// a relay hiccup doesn't turn a successful bet-build into a hard stop --
// the local file and SCREENSHOT_READY log line remain the fallback.
async function uploadScreenshot(localPath) {
  try {
    const fs = await import("node:fs/promises");
    const buffer = await fs.readFile(localPath);
    const filename = localPath.split("/").pop();
    const res = await fetch(`${RELAY_URL}/betano-screenshot`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, dataBase64: buffer.toString("base64"), contentType: "image/png" }),
    });
    if (!res.ok) throw new Error(`betano-screenshot upload ${res.status}`);
    const { path } = await res.json();
    return `${RELAY_URL}${path}`;
  } catch (err) {
    console.error(`[betano-driver] Screenshot upload failed (non-fatal, local file/log line remain the fallback):`, err.message);
    return null;
  }
}

// Last-resort direct Telegram send on a hard stop -- see the
// TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID comment above for why this exists
// alongside (not instead of) OpenClaw's own relay. Uses Telegram's Bot
// API directly, passing screenshotUrl straight through as the `photo`
// parameter -- Telegram's own servers fetch it from the relay, so this
// needs no local file handling at all, sidestepping every problem the
// local-path/buffer approaches hit earlier. No-ops quietly (just a log
// line) if either env var is unset, or if the send itself fails for any
// reason -- this must never throw and turn a hard-stop's own error
// reporting into a second, worse failure.
// `diagnostics` (optional): { elapsedMs, loginWasNeeded, lastFallback } --
// added 2026-11-06 so a hard stop is diagnosable from the Telegram message
// alone instead of needing a code-reading session each time one shows up.
async function notifyHardStopDirect(player, errorMessage, screenshotUrl, diagnostics) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error(`[betano-driver] Direct Telegram notify skipped -- TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set.`);
    return;
  }
  const prefix = `🛑 Hard stop building a bet for ${player} (direct notify -- OpenClaw's own relay may not have gotten to this).\n\n`;
  let diagLine = "";
  if (diagnostics) {
    const parts = [];
    if (typeof diagnostics.elapsedMs === "number") parts.push(`${Math.round(diagnostics.elapsedMs / 1000)}s into this run`);
    if (typeof diagnostics.loginWasNeeded === "boolean") parts.push(diagnostics.loginWasNeeded ? "login was needed" : "already logged in");
    if (diagnostics.lastFallback) parts.push(`last AI action: "${diagnostics.lastFallback.slice(0, 120)}"`);
    if (parts.length) diagLine = `(${parts.join(" · ")})\n\n`;
  }
  // Confirmed live (2026-09-25): a real hard stop's error message can
  // embed a full betslip snapshot dump (every leg's text, odds, bonus
  // banners) once several legs are in -- an 8-leg slip's error pushed
  // this well past Telegram's sendPhoto caption limit (1024 chars),
  // making the notify call itself fail with "message caption is too
  // long." That's exactly the silent-failure blind spot this function
  // exists to close, so it must never fail this way -- truncate
  // conservatively rather than trust the error message to always be
  // Telegram-safe length. diagLine is budgeted for too now, not just prefix.
  const maxErrorLen = 900 - prefix.length - diagLine.length;
  const truncatedError = errorMessage.length > maxErrorLen ? `${errorMessage.slice(0, maxErrorLen)}… (truncated)` : errorMessage;
  const caption = `${prefix}${diagLine}${truncatedError}`;
  try {
    const endpoint = screenshotUrl ? "sendPhoto" : "sendMessage";
    const body = screenshotUrl
      ? { chat_id: TELEGRAM_CHAT_ID, photo: screenshotUrl, caption }
      : { chat_id: TELEGRAM_CHAT_ID, text: caption };
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${endpoint}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(JSON.stringify(data));
    console.error(`[betano-driver] Direct Telegram notify sent (messageId: ${data.result.message_id}).`);
  } catch (err) {
    console.error(`[betano-driver] Direct Telegram notify failed:`, err.message);
  }
}

// Every hard stop gets a knowledge-log entry now, not just a resolved
// recovery (recoverBetslipMismatch's own write has its own call site) --
// so an unexplained hard stop leaves a queryable trace in the Sheet-backed
// log instead of only a Telegram message that scrolls out of view. `fix`
// is deliberately blank: a hard stop is, by definition, unresolved -- the
// relay's /openclaw-knowledge route accepts that as of 2026-11-06. Never
// throws, same discipline as every other direct-notify function here.
async function logHardStopToKnowledge(player, errorMessage, diagnostics, page) {
  try {
    await fetch(`${RELAY_URL}/openclaw-knowledge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category: "hard-stop",
        problem: errorMessage,
        fix: "",
        context: `${player} -- ${Math.round(diagnostics.elapsedMs / 1000)}s into run, login ${diagnostics.loginWasNeeded ? "was" : "was not"} needed, last AI action: ${diagnostics.lastFallback || "none"}, page: ${page ? page.url() : "n/a"}`,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn(`[betano-driver] Hard-stop knowledge-log write failed (non-fatal):`, err.message);
  }
}

// Same direct-send reasoning as notifyHardStopDirect above. Sent for every
// bet right after it's built on Betano, FYI only -- as of 2026-10-21 there
// is no approval step to wait for, this is purely Winston's own record of
// what's about to be placed (and still arrives before the real BET NOW
// click happens, same ordering as before). Same never-throw discipline as
// notifyHardStopDirect: a failure here must never break the actual build
// flow.
async function notifyBetBuiltDirect(player, betNumber, stake, combinedOdds, potentialReturn, screenshotUrls) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log(`[betano-driver] Direct Telegram notify (bet built) skipped -- TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set.`);
    return;
  }
  const caption = `🎯 Bet ${betNumber} built for ${player} -- stake €${stake} @ ${combinedOdds ?? "?"} -- potential return €${potentialReturn ?? "?"}. Placing now.`;
  try {
    const urls = screenshotUrls && screenshotUrls.length ? screenshotUrls : [null];
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      // Multiple legs-scrolled screenshots (see captureBetslipScreenshots)
      // sent as separate messages -- the full caption only on the first, a
      // short part marker on the rest, so Winston isn't shown the same
      // summary repeated once per screenshot.
      const partSuffix = urls.length > 1 ? ` (screenshot ${i + 1}/${urls.length})` : "";
      const endpoint = url ? "sendPhoto" : "sendMessage";
      const body = url
        ? { chat_id: TELEGRAM_CHAT_ID, photo: url, caption: i === 0 ? `${caption}${partSuffix}` : partSuffix.trim() || `Bet ${betNumber} screenshot ${i + 1}/${urls.length}` }
        : { chat_id: TELEGRAM_CHAT_ID, text: caption };
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${endpoint}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(JSON.stringify(data));
    }
    console.log(`[betano-driver] Direct Telegram notify (bet built) sent for ${player} bet ${betNumber}.`);
  } catch (err) {
    console.error(`[betano-driver] Direct Telegram notify (bet built) failed:`, err.message);
  }
}

// Confirmed live (2026-09-24): a run reached awaiting_confirmation with a
// fully correct pendingBet payload (all 6 legs, right stake/return --
// verifyBetslipMatchesPlan had genuinely passed, immediately beforehand,
// in main()) and STILL sent Winston a completely blank screenshot --
// .bet-slip-container had vanished from the DOM entirely by the time
// this function's own .screenshot() call ran. Confirmed not a
// compositing artifact (element-scoped betslip screenshots of a real
// populated slip have rendered correctly all session) and not a stale
// download (the live page, checked directly afterward, matched the
// blank screenshot exactly). Something resets the client-side selection
// state in the narrow window between that verification and this
// function running -- root cause not yet found. Re-verifying here, as
// the very first thing this function does, collapses that race to the
// minimum possible (verify and capture now sequential, nothing else
// between them) and, more importantly, converts a silent false-success
// report into a proper hard-stop with an accurate error -- the same
// value verifyBetslipMatchesPlan's original call already provides for
// slower drift, just tightened to catch a wipe this fast too.

// Crops a just-captured screenshot (already clipped to the CSS viewport,
// still oversized because the capture's pixel density is locked at the
// wrong 2.0x -- see the callers' own comments) down to the real content
// bounds, in place. window.devicePixelRatio is the browser's own live
// measurement of the real effective DPR (native retina x Chrome zoom) --
// used directly rather than a hardcoded ratio, so this self-corrects if
// the zoom level ever changes. Best-effort: logs and leaves the
// oversized file untouched on any failure, rather than losing the
// screenshot entirely over a cosmetic crop step.
async function cropScreenshotToRealContent(page, path) {
  try {
    const { cssW, cssH, dpr } = await page.evaluate(() => ({
      cssW: document.documentElement.clientWidth,
      cssH: document.documentElement.clientHeight,
      dpr: window.devicePixelRatio,
    }));
    const realWidth = Math.round(cssW * dpr);
    const realHeight = Math.round(cssH * dpr);
    const cropped = await sharp(path).extract({ left: 0, top: 0, width: realWidth, height: realHeight }).toBuffer();
    await import("node:fs/promises").then((fs) => fs.writeFile(path, cropped));
  } catch (err) {
    console.error(`[betano-driver] Screenshot crop failed (non-fatal, oversized file left as-is):`, err.message);
  }
}
// Confirmed live (2026-09-24), after an extensive misdirected hunt
// (toggle races, Stagehand DOM instrumentation, zoom, CDP scale
// overrides -- all ruled out): element-scoped .screenshot() on this
// specific position:fixed widget is fundamentally broken in Playwright
// and reliably produces a blank capture, full stop -- independent of leg
// count, timing, or actual on-page state (verifyBetslipMatchesPlan, a
// completely different code path checking .innerText(), was correct
// every single time; only the pixel capture was broken). A plain
// viewport screenshot (fullPage: false, NOT fullPage: true -- that one
// has the documented position:fixed stitching problem) captures the
// identical fixed-position content correctly, confirmed directly.
//
// Black bars on the right/bottom, root-caused and fixed in two stages,
// confirmed live (2026-09-24): a `clip` to the live CSS viewport bounds
// the *source* region correctly but doesn't fix the output raster's
// pixel density (locked at a wrong 2.0x deviceScaleFactor regardless,
// confirmed via both Playwright's clip and raw CDP's clip.scale
// parameter -- ruled out both). Real fix: cropScreenshotToRealContent()
// crops the already-captured PNG's pixels after the fact, to bounds
// computed from the live window.devicePixelRatio.
async function captureViewportCropped(page, path) {
  const { width: cssW, height: cssH } = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  }));
  await page.screenshot({ path, fullPage: false, clip: { x: 0, y: 0, width: cssW, height: cssH } });
  await cropScreenshotToRealContent(page, path);
}

// Confirmed live (2026-09-25): Betano's betslip legs list
// (`.betslip-bets-wrapper`) scrolls *internally* once it has enough legs
// (confirmed on a real 9-leg bet: scrollHeight 1178px vs. clientHeight
// 834px, overflow-y: auto) -- and since the betslip panel is
// position:fixed, it's bounded by the real viewport no matter what, so a
// single screenshot only ever shows whatever's currently scrolled into
// view (confirmed: a real capture showed only 7 of 9 legs, cut off right
// after the header, missing the ones scrolled below the fold).
//
// Rather than attempt pixel-perfect stitching of the wrapper's scrolled
// content into one seamless image (real risk of getting the compositing
// math subtly wrong with no live browser here to verify it against),
// this takes the lower-risk path: capture one full screenshot per scroll
// position and return all of them, so every leg is visible somewhere
// across the set, at the cost of possibly more than one image for a
// long accumulator. Returns an array of local file paths, always at
// least one.
async function captureBetslipScreenshots(page, pathPrefix) {
  const wrapper = page.locator(".betslip-bets-wrapper");
  const scrollInfo = (await wrapper.count()) > 0
    ? await wrapper.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight })).catch(() => null)
    : null;

  if (!scrollInfo || scrollInfo.scrollHeight <= scrollInfo.clientHeight + 4) {
    // Not scrollable (or wrapper not found/not applicable, e.g. Single
    // mode with no shared legs list) -- normal single capture.
    const path = `${pathPrefix}.png`;
    await captureViewportCropped(page, path);
    return [path];
  }

  const paths = [];
  let scrollTop = 0;
  let index = 0;
  await wrapper.evaluate((el) => { el.scrollTop = 0; });
  for (;;) {
    const path = `${pathPrefix}-part${index + 1}.png`;
    await captureViewportCropped(page, path);
    paths.push(path);
    scrollTop += scrollInfo.clientHeight;
    if (scrollTop >= scrollInfo.scrollHeight) break;
    index += 1;
    await wrapper.evaluate((el, top) => { el.scrollTop = top; }, scrollTop);
    await page.waitForTimeout(150); // let the scrolled content actually render before capturing
  }
  await wrapper.evaluate((el) => { el.scrollTop = 0; }).catch(() => {}); // reset for whatever runs next
  return paths;
}

async function takeScreenshot(page, player, label, plan) {
  await verifyBetslipMatchesPlan(page, plan);
  const dir = SCREENSHOT_DIR;
  await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }));
  const pathPrefix = `${dir}/${player}-${label}-${Date.now()}`;
  const paths = await captureBetslipScreenshots(page, pathPrefix);
  const results = [];
  for (const path of paths) {
    console.log(`[betano-driver] SCREENSHOT_READY: ${path}`);
    const url = await uploadScreenshot(path);
    if (url) console.log(`[betano-driver] SCREENSHOT_URL: ${url}`);
    results.push({ path, url });
  }
  return results;
}

function metricsDelta(before, after) {
  const delta = {};
  Object.keys(after || {}).forEach((k) => { if (typeof after[k] === "number") delta[k] = after[k] - ((before && before[k]) || 0); });
  return delta;
}
function sumMetrics(deltas) {
  const total = {};
  deltas.forEach((d) => Object.keys(d).forEach((k) => { total[k] = (total[k] || 0) + d[k]; }));
  return total;
}

function makeFallbackLog() {
  const entries = [];
  return {
    entries,
    async withAiFallback(page, stagehand, description, matchLabel, selection, knownUrl, deterministicFn) {
      try {
        return await deterministicFn();
      } catch (err) {
        if (err instanceof CloudflareChallengeError) throw err;
        if (knownUrl) {
          await gotoMatchPage(page, knownUrl);
        }
        const before = { ...stagehand.metrics };
        const result = await stagehand.page.act(description);
        const after = { ...stagehand.metrics };
        entries.push({ description, deterministicError: err.message, at: new Date().toISOString(), metricsBefore: before, metricsAfter: after, metrics: metricsDelta(before, after) });
        // Polled, not a single immediate check -- this was the one place
        // in the file still doing a bare unpolled read right after a UI
        // action, the exact race pattern already fixed everywhere else
        // (fillStake, clickAndVerifyLeg, clearBetslip). Confirmed live
        // (2026-09-25) this specific gap wasn't the primary cause of that
        // day's incident (clickAndVerifyLeg's own poll was too tight --
        // see its comment), but there's no reason this check should stay
        // any less reliable than every other verification in this file.
        const deadline = Date.now() + 2000;
        let snapshot = "";
        while (Date.now() < deadline) {
          snapshot = await betslipSnapshot(page);
          if (selectionAppearsIn(snapshot, selection)) return result;
          await page.waitForTimeout(150);
        }
        throw new Error(`AI fallback for ${matchLabel} ("${selection}") reported success but the leg never appeared in the betslip after 2s -- betslip shows: "${snapshot}"`);
      }
    },
  };
}

async function buildBetOnBetano(page, stagehand, plan, withAiFallback) {
  if (plan.conflicts.length) throw new SameMatchConflictError(plan.conflicts);

  const fixtureIndex = await buildFixtureIndex(page, plan.matchesNeeded);

  for (const step of plan.steps) {
    // Confirmed live (2026-09-24): the Session Timer can appear mid-build,
    // not just after fillStake or between navigations -- one real
    // occurrence covered the page and intercepted every click attempt on
    // a leg for 30+ seconds straight (the deterministic click retrying
    // against an overlay it couldn't get past), timed out, fell through
    // to the AI fallback (which also couldn't add the leg through the
    // same overlay), hard-stopped -- and the countdown expired during all
    // of this, force-logging the session out and wiping all 5 already-
    // built legs. Checking proactively before every single leg's click
    // attempt, not just reactively after something already went wrong.
    await dismissSessionTimer(page, "before leg click (proactive, main loop)");
    const fixtureEntry = fixtureIndex[step.match];
    const knownUrl = fixtureEntry && fixtureEntry.href ? new URL(fixtureEntry.href, "https://www.betano.pt").toString() : null;
    const description = step.type === "list-pick"
      ? `On the EPL fixtures list (${EPL_FIXTURES_URL}), find the ${step.match} fixture and click its "${POSITION_LABEL[step.position]}" price button`
      : knownUrl
        ? `Back "${step.selection}" in the ${step.market} market on this page.`
        : `Navigate to the ${step.match} match page (search the EPL fixtures list at ${EPL_FIXTURES_URL} first if you're not already there), then back "${step.selection}" in the ${step.market} market`;
    await withAiFallback(page, stagehand, description, step.match, step.selection, step.type === "match-page-pick" ? knownUrl : null, () =>
      step.type === "list-pick" ? executeListPick(page, step, fixtureEntry) : executeMatchPagePick(page, step, fixtureEntry)
    );
    // Winston observed, repeatedly, across multiple live runs: clicking
    // straight into the next leg with no pause after one lands doesn't
    // give Betano's own UI time to settle (the live-odds/betslip re-render
    // that follows each click) before the next click arrives. A flat 1s
    // pause between legs, every leg (not just list-picks -- match-page
    // picks get it too, on top of whatever navigation already took).
    await page.waitForTimeout(1000);
  }

  await verifyMultiple(page);
  // Captured here, not inside fillStake -- the combo label ("Double = 1
  // 3.68") is present once legs are in Multiple mode, independent of
  // whether a stake has been entered yet.
  const combinedOdds = extractCombinedOdds(await betslipSnapshot(page));
  const potentialReturn = await fillStake(page, plan.stake);
  return { potentialReturn, combinedOdds };
}

async function claimNextJob() {
  const res = await fetch(`${RELAY_URL}/betfair-place-request/next`);
  if (!res.ok) throw new Error(`betfair-place-request/next ${res.status}`);
  const data = await res.json();
  if (!data.job) return null;
  const bets = (data.bets || []).filter((b) => b.player === data.job.player).sort((a, b) => a.sheetColIdx - b.sheetColIdx);
  if (!bets.length) throw new Error(`Claimed a job for "${data.job.player}" but /next returned no matching bets for them`);
  return { player: data.job.player, test: data.job.test, writeSheetOnTest: !!data.job.writeSheetOnTest, bets };
}

// Confirmed live (2026-10-10): this used to be called ONCE, batched, only
// after the whole job's last bet -- a real job's bet 1 placed for real,
// then bet 2 hard-stopped before that single end-of-job call ever
// happened, so bet 1's real result never got reported to the Sheet at
// all, even though real money had genuinely been placed. Now called once
// per bet, immediately after each one's own placement, so an early bet's
// result is never held hostage by a later bet's failure.
//
// results: a single-bet [{sheetColIdx, winAmount}] array (always length
// 1 now -- the per-bet call site below builds it fresh each time, not
// accumulated across bets). writeSheetOnTest is only ever true when the
// job itself was explicitly queued with it set (see betfairQueue.js's
// addRequest()) -- passing it through here is what lets server.js write
// this into the real Sheet even though test is also true, for that one
// deliberate test rather than every test run. completeJob (default true)
// must be false for every bet except the genuinely last one in the job --
// true clears the queue claim, which would wrongly end the job early if
// called after bet 1 while bet 2 still needs building.
async function reportPlaced(player, test, results, writeSheetOnTest, completeJob = true) {
  const res = await fetch(`${RELAY_URL}/betfair-place-result`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ player, test, writeSheetOnTest, results, completeJob }),
  });
  if (!res.ok) throw new Error(`betfair-place-result ${res.status}`);
  // Confirmed live (2026-09-28): this response body -- server.js's own
  // per-bet {sheetColIdx, status} outcomes array, the actual real/failed
  // result of each adminSetWinValue call -- was never read or logged
  // anywhere, only res.ok was checked. That left NO log-based way to
  // confirm whether a Sheet write actually succeeded; verifying it required
  // falling back to reading the live Sheet directly instead. Logged now so
  // the driver's own stdout is a complete record on its own.
  const data = await res.json().catch(() => null);
  if (data) console.log(`[betano-driver] betfair-place-result outcomes for ${player}:`, JSON.stringify(data.outcomes || []));
}

async function clearJob(player) {
  const res = await fetch(`${RELAY_URL}/betfair-place-request/clear`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ player }),
  });
  if (!res.ok) throw new Error(`betfair-place-request/clear ${res.status}`);
}

async function main() {
  const claimed = await claimNextJob();
  if (!claimed) { console.log("[betano-driver] No pending job in the queue -- nothing to do."); process.exit(0); }
  const { player, test, writeSheetOnTest, bets } = claimed;
  console.log(`[betano-driver] Claimed job for ${player}${test ? " (test mode)" : ""}${writeSheetOnTest ? " (writeSheetOnTest)" : ""} -- ${bets.length} bet(s) to build.`);

  const { withAiFallback, entries: fallbackLog } = makeFallbackLog();
  // Declared here, assigned inside the try block below -- referenced in
  // both catch (page.url()/screenshot) and finally (page.close()), which
  // both need to handle it still being undefined if the browser connection
  // itself is what failed.
  let page;
  // Hard-stop diagnostic context -- declared here (not inside try) so the
  // catch block below can still read them even if the failure happens
  // before they're ever assigned (e.g. the browser connection itself).
  const runStartedAt = Date.now();
  let loginWasNeeded = null; // null = never reached ensureLoggedIn

  try {
    // Confirmed live (2026-09-28): connectOverCDP() used to run BEFORE
    // this try block even started. A real live failure here
    // (browserType.connectOverCDP: Timeout 30000ms exceeded) meant the
    // whole hard-stop path -- screenshot, notifyHardStopDirect, clearJob
    // for a test job -- was skipped entirely: the rejection only reached
    // the global unhandledRejection handler (added earlier the same week
    // to stop a DIFFERENT silent-crash mode), which just logs and returns.
    // The claimed job was then left stuck until the queue's own 15-minute
    // claim TTL happened to revert it -- no Telegram notification, no
    // trace anyone would see without going looking. Moved inside the try
    // block, same reasoning as the fixtures-list navigation just below,
    // which got the identical fix on 2026-09-23 for the identical failure
    // shape.
    const browser = await chromium.connectOverCDP(CDP_URL);
    const context = browser.contexts()[0];
    if (!context) throw new Error(`No browser context found at ${CDP_URL} -- is the betano profile actually running and logged in?`);
    page = await context.newPage();

    // Navigate once, up front -- same lesson as Betfair's build: a brand-new
    // page.newPage() tab starts on about:blank, and clearBetslip() (called
    // at the top of the loop below, for every bet including Bet 1) needs a
    // real page loaded to check at all. Moved inside the try block on
    // purpose: a failure here used to skip the hard-stop screenshot + relay
    // error report entirely, leaving the job stuck "claimed" with zero
    // failure trace -- confirmed live (2026-09-23).
    await gotoFixturesList(page);
    await dismissMarketingPopup(page, "main: after gotoFixturesList");
    await dismissSessionTimer(page, "main: after gotoFixturesList");
    await dismissCookieBanner(page, "main: after gotoFixturesList");
    // Checked once, right here, before anything else -- see
    // ensureLoggedIn's own comment for why this matters most now that
    // poll.js runs this fully unattended, every week, with nobody around
    // to notice a stale login before it's already failed confusingly
    // downstream. Attempts automatic recovery itself first (saved-
    // credential autofill only, never typing/guessing) -- only reaches
    // Winston as a hard stop if that doesn't work.
    loginWasNeeded = await ensureLoggedIn(page);
    await warmUpAccountBalance(page);

    for (const [i, exportedBet] of bets.entries()) {
      const label = `bet${i + 1}`;
      const plan = buildBetPlan(exportedBet);
      if (plan.skipped.length) throw new UnparseableLegError(label, plan.skipped);

      // Stagehand rebuilt fresh per bet, not once for the whole job --
      // confirmed live on Betfair's build: its CDP session didn't survive
      // sitting idle through a multi-minute wait (originally
      // pollForDecision's approval wait; kept as the safer default even
      // now that nothing waits that long between bets).
      // Created before clearBetslip now (used to come after) so
      // clearBetslip can use the same narrow AI-fallback pattern as leg
      // building, for exactly the kind of thing that stranded bet 2 once
      // already -- an unexpected panel/popup blocking the clear button
      // that deterministic retries alone can't dismiss.
      // gpt-5-mini deprecated by OpenAI (shutdown Dec 11, 2026) -- switched
      // to its listed replacement, gpt-6.1-terra, confirmed directly off
      // OpenAI's own deprecations page rather than guessed.
      const stagehand = new Stagehand({ env: "LOCAL", modelName: "openai/gpt-6.1-terra", localBrowserLaunchOptions: { cdpUrl: CDP_URL } });
      await stagehand.init();
      await stagehand.stagehandContext.getStagehandPage(page);

      await clearBetslip(page, stagehand, fallbackLog);

      const { potentialReturn, combinedOdds } = await buildBetOnBetano(page, stagehand, plan, withAiFallback);
      // Root-caused, confirmed live (2026-09-24) via an independent
      // CDP-level navigation watcher outside driver.js's own process, not
      // just observed: a genuine top-level page reload occurs around when
      // fillStake() fires -- a real GET "Document" request to the exact
      // same fixtures-list URL, followed by fresh DOMContentLoaded/LOAD
      // events, not merely a DOM element reappearing. Cause of the reload
      // itself is still unknown (Betano's own doing, not driver.js's --
      // nothing else touches the page at that point), but the effect is
      // fully handled: Betano persists betslip selections across a reload
      // (confirmed, BETANO_RECON.md section 3), and this defensive
      // dismiss + the verifyBetslipMatchesPlan check right after already
      // recover from it cleanly -- confirmed end to end on a genuinely
      // clean run, all 6 legs intact post-reload. Kept here, right after
      // the build and before anything else, same idempotent
      // no-op-if-absent pattern as everywhere else these get called.
      await dismissMarketingPopup(page, "main: after build, before verify");
      await dismissSessionTimer(page, "main: after build, before verify");
      // Verified once here, right after the build (catches slower drift
      // early, before wasting time on a screenshot that's already
      // doomed), and again inside takeScreenshot itself, immediately
      // before capturing -- which check ends up throwing narrows down
      // roughly when a wipe happened, useful diagnostic signal until the
      // actual root cause (see takeScreenshot's own comment) is found.
      // One AI-assisted recovery attempt on a mismatch here -- nothing's
      // been placed yet, see recoverBetslipMismatch's own comment.
      try {
        await verifyBetslipMatchesPlan(page, plan);
      } catch (mismatchErr) {
        await recoverBetslipMismatch(page, stagehand, plan, mismatchErr, fallbackLog, player, label);
      }
      const screenshots = await takeScreenshot(page, player, label, plan);
      // Plural now -- a long accumulator's betslip can scroll internally
      // (confirmed live 2026-09-25, a real 9-leg bet only showed 7 legs
      // in a single screenshot), so takeScreenshot can return more than
      // one image. screenshotPath/screenshotUrl (singular) kept alongside
      // for anything still reading the old shape -- always the first
      // screenshot, same as before when there was only ever one.
      const screenshotPaths = screenshots.map((s) => s.path);
      const screenshotUrls = screenshots.map((s) => s.url).filter(Boolean);
      // Explicit stdout line for stake/combined odds/potential return --
      // confirmed live (2026-09-28): Telegram hand-offs were always
      // reporting a potential return of 0, root-caused to this figure
      // never actually being logged anywhere before now. SCREENSHOT_URL
      // already proved a plain stdout line is what reliably reaches the
      // Telegram hand-off -- same pattern here, not a guess.
      console.log(`[betano-driver] ${label} summary: stake €${plan.stake} @ ${combinedOdds ?? "?"} -- potential return €${potentialReturn ?? "?"}`);
      // Safe to await directly -- never throws (see the function's own
      // comment), same discipline as notifyHardStopDirect. FYI only as of
      // 2026-10-21 -- nothing waits on a reply to this anymore, see below.
      await notifyBetBuiltDirect(player, i + 1, plan.stake, combinedOdds, potentialReturn, screenshotUrls);
      console.log(`[betano-driver] ${label} built and reported for ${player}.`);

      if (test) {
        console.log(`[betano-driver] ${label} (test mode) -- simulating placement, not clicking BET NOW.`);
      } else {
        // Re-verify immediately before the irreversible click -- same
        // discipline as always (betslip state can't be assumed stable just
        // because it was correct a moment ago), now covering the time spent
        // sending the Telegram notify above rather than a human's decision
        // wait, but the check matters for exactly the same reason.
        await dismissMarketingPopup(page, "main: before REAL BET NOW click");
        await dismissSessionTimer(page, "main: before REAL BET NOW click");
        await verifyMultiple(page);
        // Same one-attempt recovery as above -- still nothing placed yet,
        // this is the last check before the irreversible click.
        try {
          await verifyBetslipMatchesPlan(page, plan);
        } catch (mismatchErr) {
          await recoverBetslipMismatch(page, stagehand, plan, mismatchErr, fallbackLog, player, label);
        }
        await placeRealBet(page, player, label, plan.stake);
        await notifyRealPlacementDirect(player, i + 1);
        console.log(`[betano-driver] ${label} REALLY PLACED for ${player}.`);
      }
      const isLastBet = i === bets.length - 1;
      const stopEarly = test && STOP_AFTER_FIRST_BET && i === 0 && !isLastBet;
      if (stopEarly) console.log(`[betano-driver] STOP_AFTER_FIRST_BET set -- reporting ${player} done after bet 1 only, not building bet 2 this run.`);
      // Reported immediately, per bet -- not batched until the job's
      // last bet (see reportPlaced()'s own comment for why that used to
      // lose an earlier bet's real result if a later bet hard-stopped).
      // completeJob only true on the bet that's genuinely ending the job
      // here -- false would wrongly clear the queue claim mid-job.
      await reportPlaced(player, test, [{ sheetColIdx: exportedBet.sheetColIdx, winAmount: potentialReturn }], writeSheetOnTest, isLastBet || stopEarly);
      if (isLastBet || stopEarly) break;
    }
  } catch (err) {
    console.error(`[betano-driver] Hard stop for ${player}:`, err.message);
    let failureUrl = null;
    // page can be undefined here -- confirmed live (2026-09-28): the
    // browser connection itself (chromium.connectOverCDP, right at the top
    // of this try block) is exactly the kind of thing that can fail before
    // `page` is ever assigned. No screenshot is possible without a page,
    // but the notify-and-release-the-claim path below still needs to run
    // regardless -- that's the actual gap this guard closes.
    if (!page) {
      console.error(`[betano-driver] No page was ever created (failed before/during browser connection) -- skipping screenshot.`);
    } else {
      console.error(`[betano-driver] Page URL at hard stop: ${page.url()}`);
      try {
        const dir = SCREENSHOT_DIR;
        await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }));
        const failurePath = `${dir}/HARDSTOP-${player}-${Date.now()}.png`;
        // Confirmed live (2026-09-24): this path still used fullPage: true,
        // the same mode already documented (BETANO_RECON.md section 3) as
        // not compositing the position:fixed betslip widget correctly --
        // it never got the fullPage:false-plus-CSS-viewport-clip fix
        // takeScreenshot() got, so a hard-stop screenshot could show the
        // rest of the page fine while the betslip itself (often the most
        // relevant part) came out missing or malformed. Same fix, same
        // reasoning, applied here too.
        const { width: cssW, height: cssH } = await page.evaluate(() => ({
          width: document.documentElement.clientWidth,
          height: document.documentElement.clientHeight,
        }));
        await page.screenshot({ path: failurePath, fullPage: false, clip: { x: 0, y: 0, width: cssW, height: cssH } });
        await cropScreenshotToRealContent(page, failurePath);
        console.error(`[betano-driver] HARDSTOP_SCREENSHOT_READY: ${failurePath}`);
        failureUrl = await uploadScreenshot(failurePath);
        if (failureUrl) console.error(`[betano-driver] HARDSTOP_SCREENSHOT_URL: ${failureUrl}`);
      } catch (screenshotErr) {
        console.error(`[betano-driver] Could not capture hard-stop screenshot:`, screenshotErr.message);
      }
    }
    // elapsedMs/loginWasNeeded/lastFallback: see warmUpAccountBalance's and
    // ensureLoggedIn's own comments for why these are worth capturing --
    // turns "why did it hard-stop" from a code-reading session into
    // something readable straight off the Telegram message and the
    // knowledge-log entry below.
    const hardStopDiagnostics = {
      elapsedMs: Date.now() - runStartedAt,
      loginWasNeeded,
      lastFallback: fallbackLog.length ? fallbackLog[fallbackLog.length - 1].description : null,
    };
    // Fires regardless of whether the screenshot itself succeeded above --
    // even a text-only notification beats the silent-failure blind spot
    // this exists to close. Never allowed to throw (see the function's
    // own comment), so it can't turn this hard-stop path into a worse one.
    await notifyHardStopDirect(player, err.message, failureUrl, hardStopDiagnostics);
    await logHardStopToKnowledge(player, err.message, hardStopDiagnostics, page);
    // Confirmed live (2026-09-24): a hard stop leaves the queue entry
    // stuck "claimed" -- nothing auto-releases it, blocking any future
    // job for anyone until someone notices and clears it manually.
    // Deliberately test-mode only: for a real job, auto-recycling the
    // claim back to available risks it getting re-claimed and rebuilt
    // from scratch after a hard stop that happened mid-real-placement --
    // same real-money duplicate-placement risk markAwaitingConfirmation's
    // own no-expiry design already guards against elsewhere. A test job
    // has no such risk (nothing real was ever placed), so auto-clearing
    // it is safe and removes real friction from testing.
    if (test) await clearJob(player).catch((clearErr) => console.error(`[betano-driver] Auto-clear after test-mode hard stop failed:`, clearErr.message));
    process.exitCode = 1;
  } finally {
    console.log(`[betano-driver] AI fallback used ${fallbackLog.length} time(s) across this job:`, fallbackLog);
    console.log(`[betano-driver] Real summed usage/cost this run:`, sumMetrics(fallbackLog.map((e) => e.metrics)));
    if (page) await page.close().catch(() => {});
  }

  process.exit(process.exitCode || 0);
}

// Guarded so test-login.js (and anything else importing this module just
// for its functions/constants) can do that without also claiming a real
// queue job and potentially building/placing a real bet -- main() only
// runs when driver.js is executed directly (`node driver.js`), same as
// before for every normal/poll.js-invoked run.
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}

export { CDP_URL, gotoFixturesList, dismissMarketingPopup, dismissSessionTimer, dismissCookieBanner, ensureLoggedIn };
