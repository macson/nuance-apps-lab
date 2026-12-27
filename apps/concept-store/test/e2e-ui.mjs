import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright";

const APP = fileURLToPath(new URL("..", import.meta.url));
const PORT = 8899;
const BASE = `http://localhost:${PORT}`;

async function launchBrowser() {
  for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
    try {
      return await chromium.launch({ headless: true, ...opts });
    } catch {
      // Try next available Chromium channel.
    }
  }
  throw new Error("No Playwright Chromium, Edge, or Chrome binary found.");
}

const server = spawn(process.execPath, ["server.mjs"], {
  cwd: APP,
  env: { ...process.env, PORT: String(PORT), CONCEPT_STORES: "sample", NUANCE_API_KEY: "" },
});

let browser = null;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("test server did not start in time")), 10_000);
    server.stdout.on("data", (chunk) => {
      if (String(chunk).includes(`localhost:${PORT}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`test server exited with code ${code}`));
    });
  });

  browser = await launchBrowser();
  const errors = [];

  // Desktop checks
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  page.on("response", (res) => {
    if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()} (${msg.location()?.url ?? ""})`);
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector("#rack .card");

  // Contract selectors + cursor readout + barge-in controls exist
  for (const selector of ["#toggle", "#status", "#captions", "#door-enter", "#cursor-toggle", "#cursor-readout", "#mic-mute", "#mic-interrupt", "#audio-settings", "#mic-select", "#speech-mode", "#speech-locale", "#headphones-mode"]) {
    assert.ok(await page.$(selector), `missing selector ${selector}`);
  }

  // No horizontal overflow on desktop
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), "desktop layout overflows horizontally");

  // Empty-space hover tracks screen region + directional hints + #cursor-readout
  await page.mouse.move(1400, 480);
  await page.waitForTimeout(160);
  const spaceCheck = await page.evaluate(() => ({
    cursor: globalThis.__conceptStore.cursor(),
    readout: document.getElementById("cursor-readout")?.textContent ?? "",
  }));
  assert.equal(spaceCheck.cursor.target?.kind, "space");
  assert.ok(spaceCheck.cursor.pointer?.region, "empty space should record pointer screen region");
  assert.ok(spaceCheck.cursor.hints?.length > 0, "empty space should include directional hints");
  assert.match(spaceCheck.readout, /Mira sees:.*empty space/i);

  // Header controls (#home, #bag-open) detect hover cleanly
  await page.locator("#home").hover();
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => globalThis.__conceptStore.cursor().target?.kind), "action");

  await page.locator("#bag-open").hover();
  await page.waitForTimeout(100);
  assert.match(await page.evaluate(() => globalThis.__conceptStore.cursor().target?.summary ?? ""), /Bag/i);

  // Cursor hover tracking on product card
  const firstCard = page.locator("#rack .card").first();
  const expectedPieceId = await firstCard.getAttribute("data-piece");
  await firstCard.hover();
  await page.waitForTimeout(120);
  const trackedAfterHover = await page.evaluate(() => ({
    cursor: globalThis.__conceptStore.cursor(),
    hasClass: document.querySelector("#rack .card")?.classList.contains("cursor-tracked") ?? false,
  }));
  assert.equal(trackedAfterHover.cursor.enabled, true);
  assert.equal(trackedAfterHover.cursor.target?.pieceId, expectedPieceId);
  assert.equal(trackedAfterHover.hasClass, true);

  // Toggle cursor sight off -> clears state and highlight
  await page.click("#cursor-toggle");
  const afterOff = await page.evaluate(() => ({
    pressed: document.getElementById("cursor-toggle")?.getAttribute("aria-pressed"),
    bodyCursor: document.body.dataset.cursor,
    cursor: globalThis.__conceptStore.cursor(),
    trackedCount: document.querySelectorAll(".cursor-tracked").length,
    readout: document.getElementById("cursor-readout")?.textContent ?? "",
  }));
  assert.equal(afterOff.pressed, "false");
  assert.equal(afterOff.bodyCursor, "off");
  assert.equal(afterOff.cursor.enabled, false);
  assert.equal(afterOff.trackedCount, 0);
  assert.match(afterOff.readout, /Cursor sight off/i);

  // Toggle back on -> check demo=picks photo hover + click pin + guide_to Close button
  await page.click("#cursor-toggle");
  await page.goto(`${BASE}/?demo=picks`, { waitUntil: "networkidle" });
  await page.waitForSelector("#piece-gallery img");

  const imgBox = await page.locator("#piece-gallery img").first().boundingBox();
  assert.ok(imgBox && imgBox.width > 50 && imgBox.height > 50);

  // Hovering on open piece photo resolves as photo-hover
  await page.mouse.move(imgBox.x + imgBox.width * 0.2, imgBox.y + imgBox.height * 0.2);
  await page.waitForTimeout(160);
  assert.equal(await page.evaluate(() => globalThis.__conceptStore.cursor().target?.kind), "photo-hover");

  // Clicking on open piece photo drops pin ring
  await page.mouse.click(imgBox.x + imgBox.width * 0.2, imgBox.y + imgBox.height * 0.2);
  await page.waitForTimeout(100);
  const pinState = await page.evaluate(() => ({
    ringCount: document.querySelectorAll(".photo-pin-ring").length,
    pin: globalThis.__conceptStore.cursor().photoPin,
  }));
  assert.equal(pinState.ringCount, 1);
  assert.equal(pinState.pin?.region, "top-left");

  // Guide to Close button -> spotlights #piece-close, tracks arrival, clears on click
  const guideOut = await page.evaluate(() => globalThis.__conceptStore.guideTo({ target: "close" }));
  assert.match(guideOut.output, /top-right corner/i);
  assert.equal(await page.evaluate(() => document.getElementById("piece-close")?.classList.contains("guide-target")), true);

  const closeBox = await page.locator("#piece-close").boundingBox();
  await page.mouse.move(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
  await page.waitForTimeout(160);
  assert.equal(await page.evaluate(() => globalThis.__conceptStore.cursor().guide?.arrived), true);

  await page.click("#piece-close");
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => document.getElementById("piece-close")?.classList.contains("guide-target")), false);
  assert.equal(await page.evaluate(() => globalThis.__conceptStore.cursor().guide), null);

  // Audio settings open & controls usable (all 3 voice modes + headphones toggle)
  await page.click("#audio-settings summary");
  assert.equal(await page.isVisible("#mic-select"), true);
  assert.equal(await page.isVisible("#speech-mode"), true);
  assert.equal(await page.isVisible("#speech-locale"), true);
  assert.equal(await page.isVisible("#headphones-mode"), true);
  const modeValues = await page.evaluate(() => [...document.getElementById("speech-mode").options].map((o) => o.value));
  assert.deepEqual(modeValues, ["hybrid", "en-locked", "native"]);

  // Guide to checkout when bag is closed returns clear ASCII error
  const checkoutErr = await page.evaluate(() => globalThis.__conceptStore.guideTo({ target: "checkout" }));
  assert.equal(checkoutErr.isError, true);
  assert.match(checkoutErr.output, /Open the bag first/i);

  // Guide to brand when no panel is open keeps .guide-target attached
  const brandGuide = await page.evaluate(() => globalThis.__conceptStore.guideTo({ target: "brand", value: "Northline" }));
  assert.equal(brandGuide.isError, undefined);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector("#brands .nav.guide-target"))), true);

  // Demo bag check
  await page.goto(`${BASE}/?demo=bag`, { waitUntil: "networkidle" });
  await page.waitForSelector("#bag-items li[data-piece]");

  // Mobile layout check (including expanded Audio & Voice)
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mobile.newPage();
  mPage.on("response", (res) => {
    if (res.status() >= 400) errors.push(`mobile http ${res.status()}: ${res.url()}`);
  });
  mPage.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`mobile console: ${msg.text()}`);
  });
  mPage.on("pageerror", (err) => errors.push(`mobile pageerror: ${err.message}`));
  await mPage.goto(BASE, { waitUntil: "networkidle" });
  await mPage.waitForSelector("#rack .card");
  assert.ok(await mPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), "mobile layout overflows horizontally");
  await mPage.click("#audio-settings summary");
  const mobileDockCheck = await mPage.evaluate(() => {
    const rect = document.getElementById("persona").getBoundingClientRect();
    const cs = getComputedStyle(document.getElementById("persona"));
    return { top: rect.top, bottom: rect.bottom, vh: window.innerHeight, overflowY: cs.overflowY };
  });
  assert.ok(mobileDockCheck.top >= -1 && mobileDockCheck.bottom <= mobileDockCheck.vh + 1, `mobile #persona out of viewport: ${JSON.stringify(mobileDockCheck)}`);
  assert.equal(mobileDockCheck.overflowY, "auto");

  assert.deepEqual(errors, [], `browser errors detected:\n${errors.join("\n")}`);
  console.log("E2E UI verification passed (spatial empty space, header/photo hover, guide spotlight + arrival + clear, mobile dock, zero errors).");
} finally {
  await browser?.close();
  server.kill();
}
