/**
 * The concept store's site: the door, the brands and departments, the
 * floor, Mira's picks, a piece's page, the bag, and Mira herself in the
 * corner. The floor's state is in tools/handlers.js; Mira is reached only
 * through mira.js.
 */
import { TRACK_EVENTS, createAvatarMedia } from "@nuance-app-library/avatar-media";
import { openDevPanelIfAsked } from "@nuance-app-library/dev-panel";
import { createSayBox } from "@nuance-app-library/say-box";

import { brandsOf, departmentsOf, money, plain } from "./catalog.js";
import { attachCursorTracking, createCursorController } from "./cursor.js";
import { createMira } from "./mira.js";
import {
  SPEECH_LOCALES,
  VOICE_MODES,
  createBargeInMonitor,
  createMicMeter,
  createSpeechController,
  isLikelyAvatarEcho,
  isLowBandwidthBluetoothMic,
  needsEnglishRescue,
} from "./speech.js";
import { createFloor } from "./tools/handlers.js";

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
/** `?debug` (or the panel's own `?dev=1`): the event log. */
const DEBUG = query.has("debug") || query.get("dev") === "1";
/** `?demo=picks` or `?demo=bag`: picks and a piece's page, or a bag, with no call, for layout checks. */
const DEMO = query.get("demo");

/** What a driver reads. */
const timeline = (globalThis.__conceptStore = {
  events: [],
  conversationId: null,
  cursor: () => cursor.snapshot(),
  guideTo: (asked) => guideTo(asked),
});

const PREFS = {
  cursor: "concept-store.cursorSight",
  micId: "concept-store.micId",
  speechMode: "concept-store.speechMode",
  speechLocale: "concept-store.speechLocale",
  headphones: "concept-store.headphones",
};

function readPref(key, fallback = "") {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage errors in private/restricted browsers.
  }
}

/** The store on screen, as the server read it. */
let store = null;
let floor = null;
let conversation = null;
let unwatch = null;
let stopping = null;
let avatarSpeaking = false;
let inFlightInterrupt = null;
let audioModeSeq = 0;
let recentAvatarWords = "";
let rescueTimer = null;
let pendingRetryText = "";
let pendingRetryAttempts = 0;
let userMuted = false;
let heardTurn = "";
let lastUserTurnText = "";
let alertReasons = { bt: "", silent: "", network: "", speech: "" };
/** How many pieces of the floor are drawn, and how many more each "Show more" adds. */
let showCount = 0;
const PAGE = 36;

// ───────────────────────────── log ─────────────────────────────

/** Posts to the server's log. The server drops it unless DEBUG=1. */
function report(kind, detail = {}) {
  timeline.events.push({ at: Date.now(), kind, ...detail });
  void fetch("/debug", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, ...detail, at: Date.now() }),
  }).catch(() => {});
  if (!DEBUG) return;
  const line = document.createElement("div");
  line.textContent = `${new Date().toLocaleTimeString()}  ${kind}  ${JSON.stringify(detail)}`;
  $("log").append(line);
  $("log").scrollTop = $("log").scrollHeight;
}

function status(text) {
  $("status").textContent = text;
}

/** A quiet note to Mira about what the customer did; `reply` asks her to speak. */
function tell(note, { reply = false } = {}) {
  if (note) void conversation?.addContext(note, { reply }).catch(() => {});
}

function renderAudioAlert() {
  const messages = [alertReasons.speech, alertReasons.silent, alertReasons.network, alertReasons.bt].filter(Boolean);
  const el = $("audio-alert");
  el.hidden = messages.length === 0;
  el.textContent = messages.join(" ");
}

function setHeard(text, { interim = false } = {}) {
  const el = $("heard");
  const clean = String(text ?? "").trim();
  if (!clean) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = `${interim ? "Hearing" : "Heard"}: ${clean}`;
}

const cursor = createCursorController({
  isConnected: () => conversation?.state === "connected",
  onNote: (note) => {
    report("cursor", { note });
    tell(note);
  },
  onGuideArrival: (note) => {
    report("guide.arrived", { note });
    tell(note, { reply: !avatarSpeaking && $("working").hidden });
  },
  onChange: () => {
    syncCursorUi();
  },
});

let detachCursor = null;

function clearPin() {
  cursor.clearPhotoPin();
  detachCursor?.clearPinRing?.();
}

function clearGuide() {
  cursor.clearGuide();
  detachCursor?.clearGuideHighlight?.();
}

function syncCursorUi() {
  const snap = cursor.snapshot();
  const on = snap.enabled;
  $("cursor-toggle").setAttribute("aria-pressed", String(on));
  document.body.dataset.cursor = on ? "on" : "off";
  if (!on) {
    detachCursor?.clearHighlight?.();
    detachCursor?.clearGuideHighlight?.();
  }
  const readout = $("cursor-readout");
  if (!readout) return;
  if (!on) {
    readout.textContent = "Cursor sight off";
  } else if (snap.guide?.label) {
    readout.textContent = snap.guide.arrived
      ? `Guide: on ${snap.guide.label} - click!`
      : `Guide -> ${snap.guide.label}: ${snap.guide.lastText}`;
  } else if (snap.target?.summary) {
    const zone = snap.pointer?.region ? `${snap.pointer.region} · ` : "";
    readout.textContent = `Mira sees: ${zone}${snap.target.summary}`;
  } else {
    readout.textContent = "Mira sees: move cursor on page";
  }
}

function resolveGuideElement({ target, value } = {}) {
  const key = String(target ?? "").toLowerCase();
  const val = plain(value, 60);
  const pieceOpen = !$("piece").hidden;
  const bagOpen = !$("bag").hidden;
  const overlayOpen = pieceOpen || bagOpen;

  if (key === "clear") return { clear: true };
  if (key === "close") {
    if (pieceOpen) return { el: $("piece-close"), label: "Close button" };
    if (bagOpen) return { el: $("bag-close"), label: "Close button" };
    return { missing: "No panel is currently open to close." };
  }
  if (key === "add_to_bag") return pieceOpen ? { el: $("piece-bag"), label: "Add to bag button" } : { missing: "Open a piece first to add it to the bag." };
  if (key === "ask_mira") return pieceOpen ? { el: $("piece-ask"), label: "Ask Mira about this button" } : { missing: "Open a piece first to ask Mira about it." };
  if (key === "checkout") {
    if (!bagOpen) return { missing: "Open the bag first to see the checkout button." };
    const link = document.querySelector("#carts a");
    if (link) {
      const label = plain(String(link.textContent ?? "Checkout button").replace(/\s*\u00b7\s*/g, ", "), 80) || "Checkout button";
      return { el: link, label };
    }
    return { missing: "No checkout button is visible right now. Pick a size for an item in the bag first." };
  }
  if (key === "size") {
    if (!pieceOpen) return { missing: "Open a piece first before guiding to a size." };
    const chips = [...document.querySelectorAll("#piece-sizes .chip")];
    const match = val ? chips.find((c) => c.textContent?.trim().toLowerCase() === val.toLowerCase()) : chips[0];
    return match ? { el: match, label: plain(`size ${match.textContent?.trim()}`, 40) } : { missing: `Size "${val}" is not available on the open piece.` };
  }
  if (key === "piece") {
    const scope = bagOpen ? "#bag-items [data-piece]" : pieceOpen ? "" : "#picks-items [data-piece], #rack [data-piece]";
    if (!scope) return { missing: "Close the open piece page first to point to another piece on the floor." };
    const cards = [...document.querySelectorAll(scope)];
    const match = val ? cards.find((c) => c.getAttribute("data-piece")?.toLowerCase() === val.toLowerCase()) : cards[0];
    if (!match) return { missing: "That piece is not currently visible on the screen." };
    const p = floor?.piece(match.getAttribute("data-piece"));
    return { el: match, label: p ? plain(`${p.brand} ${p.title}`, 80) : "that piece" };
  }
  if (overlayOpen) {
    return { missing: "Close the open panel first (Close button is in the top-right corner) before guiding to that control." };
  }
  if (key === "bag") return { el: $("bag-open"), label: "Bag button" };
  if (key === "home") return { el: $("home"), label: "The Concept Store logo" };
  if (key === "show_more") return !$("more").hidden ? { el: $("more"), label: "Show more button" } : { missing: "There is no Show more button visible right now." };
  if (key === "cursor_sight") return { el: $("cursor-toggle"), label: "Cursor sight button" };
  if (key === "brand" || key === "department") {
    const sel = key === "brand" ? "#brands .nav" : "#departments .nav";
    const items = [...document.querySelectorAll(sel)];
    const match = val ? items.find((b) => b.textContent?.trim().toLowerCase().includes(val.toLowerCase())) : items[0];
    return match ? { el: match, label: plain(`${match.textContent?.trim()} ${key} filter`, 80) } : { missing: `Could not find ${key} "${val}" on screen.` };
  }
  return { missing: `Unknown guide target "${key}".` };
}

function guideTo({ target, value } = {}) {
  if (!cursor.snapshot().enabled) {
    return { output: plain("Cursor sight is turned off by the customer. Ask them to turn on Cursor sight in the top right to use live guidance.", 260), isError: true };
  }
  const resolved = resolveGuideElement({ target, value });
  if (resolved.clear) {
    clearGuide();
    return { output: "Guidance cleared." };
  }
  if (resolved.missing || !resolved.el) {
    return { output: plain(resolved.missing || "That control is not visible right now.", 260), isError: true };
  }
  const el = resolved.el;
  const label = plain(resolved.label, 80);
  if (!el.closest("#persona")) {
    el.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }
  const dir = detachCursor?.highlightGuide?.(el, `${target}:${plain(value, 40)}`, label);
  if (!dir) {
    return { output: plain(`The ${label} is not visible on screen right now.`, 260), isError: true };
  }
  report("guide.start", { target, value, label, direction: dir.text });
  if (dir.arrived) {
    return { output: plain(`The ${label} is spotlighted on screen and the customer's cursor is already right on it. Tell them to click now.`, 300) };
  }
  return {
    output: plain(`The ${label} is spotlighted in the ${dir.zone}. From the customer's current cursor position, tell them to ${dir.text}. You will get a [cursor] note the moment they land on it so you can say click now.`, 360),
  };
}

const micMeter = createMicMeter({
  onLevel: (level) => {
    $("mic-level-fill").style.width = `${Math.round(level * 100)}%`;
  },
});

const bargeInMonitor = createBargeInMonitor({
  onLevel: (level) => {
    if (speech.getMode() === "en-locked" && !speech.getHeadphones()) {
      $("mic-level-fill").style.width = `${Math.round(level * 100)}%`;
    }
  },
  isAvatarSpeaking: () => avatarSpeaking,
  isMuted: () => userMuted,
  onBargeIn: () => {
    void interruptMira("acoustic");
  },
});

function syncInterruptUi() {
  const btn = $("mic-interrupt");
  if (!btn) return;
  const live = Boolean(conversation);
  btn.disabled = !live;
  btn.classList.toggle("ready", live && avatarSpeaking);
}

async function interruptMira(reason = "voice") {
  const live = conversation;
  if (!live) return false;
  if (!avatarSpeaking && reason !== "manual") return false;
  avatarSpeaking = false;
  $("persona").classList.remove("talk");
  speech.triggerBargeIn();
  speech.setAvatarSpeaking(false);
  syncInterruptUi();
  report("interrupt", { reason });
  const promise = live.interrupt().finally(() => {
    if (inFlightInterrupt === promise) inFlightInterrupt = null;
  });
  inFlightInterrupt = promise;
  return promise;
}

function clearRescueTimer() {
  if (rescueTimer !== null) {
    clearTimeout(rescueTimer);
    rescueTimer = null;
  }
}

async function sendEnglishLockedText(text, { isRetry = false } = {}) {
  const live = conversation;
  if (!live || userMuted || speech.getMode() !== "en-locked") return;
  if (avatarSpeaking) {
    await interruptMira("voice");
  } else if (inFlightInterrupt) {
    await inFlightInterrupt;
  }
  if (conversation !== live || userMuted || speech.getMode() !== "en-locked") return;
  if (!live.raw.canSendText?.()) {
    report("typed.problem", { why: "session not connected" });
    return;
  }
  cursor.flushNow();
  if (!isRetry) {
    pendingRetryText = text;
    pendingRetryAttempts = 0;
  }
  setHeard(text);
  report("heard", { text, source: "en-locked", retry: isRetry });
  try {
    await live.raw.sendText?.(text);
  } catch (error) {
    report("typed.problem", { why: String(error?.message ?? error) });
  }
}

function handleHybridFinal(text) {
  const live = conversation;
  if (!live || userMuted || speech.getMode() !== "hybrid") return;
  const cleanText = plain(text, 360);
  if (!cleanText) return;
  if (avatarSpeaking && isLikelyAvatarEcho(cleanText, recentAvatarWords)) return;
  clearRescueTimer();
  rescueTimer = setTimeout(() => {
    rescueTimer = null;
    if (conversation !== live || userMuted || speech.getMode() !== "hybrid") return;
    if (isLikelyAvatarEcho(cleanText, recentAvatarWords)) return;
    // Compare against the preserved full user turn text (never wiped by herWords).
    const nativeSnapshot = heardTurn || lastUserTurnText;
    if (!needsEnglishRescue(nativeSnapshot, cleanText)) return;
    const note = `[heard] The customer spoke English and said: ${cleanText}`;
    setHeard(`${cleanText} (English assist)`);
    report("heard.rescue", { native: nativeSnapshot, english: cleanText });
    void live.addContext(note, { whileSpeaking: "revise" }).catch(() => {});
  }, 360);
}

const speech = createSpeechController({
  initialMode: readPref(PREFS.speechMode, "hybrid"),
  initialLocale: readPref(PREFS.speechLocale, "en-US"),
  initialHeadphones: readPref(PREFS.headphones, "1") !== "0",
  getRecentAvatarText: () => recentAvatarWords,
  onInterim: (text) => {
    if (!text) {
      if (speech.getMode() === "en-locked") setHeard("");
      return;
    }
    if (speech.getMode() === "en-locked") setHeard(text, { interim: true });
  },
  onFinal: (text) => {
    if (speech.getMode() === "en-locked") void sendEnglishLockedText(text);
    else if (speech.getMode() === "hybrid") handleHybridFinal(text);
  },
  onBargeIn: () => {
    void interruptMira("voice");
  },
  onWarning: (message) => {
    alertReasons.speech = message;
    renderAudioAlert();
  },
  onStateChange: (state) => {
    $("speech-mode").value = state.mode;
    $("speech-locale").value = state.locale;
    $("speech-locale").disabled = state.mode === "native";
    $("headphones-mode").checked = state.headphones;
    $("headphones-mode").disabled = state.mode === "native";
  },
});

async function refreshMicDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  const mics = devices.filter((device) => device.kind === "audioinput");
  const select = $("mic-select");
  const saved = readPref(PREFS.micId, "");
  const current = conversation?.user?.microphoneId || saved || select.value || "";
  select.replaceChildren(new Option("System default", ""));
  for (const [index, mic] of mics.entries()) {
    const label = mic.label || `Microphone ${index + 1}`;
    select.append(new Option(label, mic.deviceId));
  }
  if ([...select.options].some((option) => option.value === current)) {
    select.value = current;
  }
  const activeLabel = select.value
    ? (select.selectedOptions?.[0]?.textContent ?? "")
    : (mics.find((m) => m.deviceId === "default")?.label || mics[0]?.label || "");
  alertReasons.bt = isLowBandwidthBluetoothMic(activeLabel)
    ? "Bluetooth hands-free mic detected (low bandwidth can hurt English recognition). Switch to a wired or laptop mic if Mira mishears you."
    : "";
  renderAudioAlert();
}

function syncMicMeter() {
  const track = conversation?.user?.audioTrack?.mediaStreamTrack ?? null;
  if (track && !userMuted && speech.getMode() !== "en-locked") {
    micMeter.start(track);
  } else {
    micMeter.stop();
  }
}

async function applyAudioMode(live = conversation) {
  if (!live || live !== conversation) return;
  const seq = ++audioModeSeq;
  const stale = () => seq !== audioModeSeq || live !== conversation;
  const user = live.user;
  const mode = speech.getMode();
  clearRescueTimer();

  if (mode === "en-locked") {
    // Always mute the raw LiveKit mic BEFORE starting browser speech recognition
    // so both paths cannot transmit duplicate turns.
    alertReasons.silent = "";
    let muteFailed = false;
    try {
      if (user && !user.isMuted) await user.muteAudio();
    } catch (error) {
      muteFailed = true;
      alertReasons.speech = `Could not mute raw mic for English-Locked mode (${error?.message ?? error}). Staying on Mute until resolved.`;
    }
    if (stale()) return;
    micMeter.stop();
    speech.setMuted(userMuted || muteFailed);
    if (speech.getMode() === "en-locked" && !muteFailed) {
      speech.start();
    }
    if (speech.getMode() === "en-locked" && !speech.getHeadphones() && !userMuted && !muteFailed) {
      const preferredMic = $("mic-select").value || readPref(PREFS.micId, "");
      void bargeInMonitor.start(preferredMic);
    } else {
      bargeInMonitor.stop();
    }
    renderAudioAlert();
  } else if (mode === "hybrid") {
    // Native full-duplex mic stays live for instant zero-latency barge-in,
    // while English-locked browser STT quietly rescues noisy/non-English transcripts.
    bargeInMonitor.stop();
    if (userMuted) alertReasons.silent = "";
    try {
      if (user) {
        if (userMuted && !user.isMuted) await user.muteAudio();
        else if (!userMuted && user.isMuted) await user.unmuteAudio();
      }
    } catch {
      // Ignore mute errors while connecting/disconnecting.
    }
    if (stale()) return;
    speech.setMuted(userMuted);
    speech.start();
    syncMicMeter();
    renderAudioAlert();
  } else {
    bargeInMonitor.stop();
    speech.stop();
    if (userMuted) alertReasons.silent = "";
    try {
      if (user) {
        if (userMuted && !user.isMuted) await user.muteAudio();
        else if (!userMuted && user.isMuted) await user.unmuteAudio();
      }
    } catch {
      // Ignore mute errors while connecting/disconnecting.
    }
    if (stale()) return;
    syncMicMeter();
    renderAudioAlert();
  }
  $("mic-mute").disabled = false;
  $("mic-mute").setAttribute("aria-pressed", String(userMuted));
  $("mic-mute").textContent = userMuted ? "Muted" : "Mute";
  syncInterruptUi();
}

// ───────────────────────────── drawing ─────────────────────────────

/** A Shopify picture at a width; any other picture as it is. */
function sized(src, width) {
  if (!src.startsWith("https://cdn.shopify.com/")) return src;
  const url = new URL(src);
  url.searchParams.set("width", String(width));
  return url.href;
}

function el(tag, className, text) {
  const made = document.createElement(tag);
  if (className) made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

/** A pressed-or-not button: a nav link, a size, a filter. */
function choice(label, pressed, onClick, className = "chip") {
  const button = el("button", className, label);
  button.type = "button";
  button.setAttribute("aria-pressed", String(pressed));
  button.addEventListener("click", onClick);
  return button;
}

const brandLine = (piece) => `${piece.brand}${piece.line ? ` · ${piece.line}` : ""}`;

function card(piece) {
  const li = el("li", "card");
  li.dataset.piece = piece.id;
  const open = el("button", "card-open");
  open.type = "button";
  open.setAttribute("aria-label", `${piece.brand} ${piece.title}${piece.color ? `, ${piece.color}` : ""}`);
  const image = el("img");
  image.loading = "lazy";
  image.alt = "";
  image.src = sized(piece.image, 520);
  open.append(image, el("span", "brand", brandLine(piece)), el("span", "title", piece.title), el("span", "meta", [piece.color, money(piece.price)].filter(Boolean).join(" · ")));
  open.addEventListener("click", () => opened(piece.id));
  li.append(open);
  return li;
}

function render() {
  const view = floor.view();
  const { brand, department, audience } = view.where;

  $("brands").replaceChildren(...brandsOf(store).map(([name]) => choice(name, name === brand, () => walked({ brand: name === brand ? "" : name, department, audience }), "nav")));
  $("departments").replaceChildren(
    choice("Everything", !department && view.looking === null, () => walked({ brand, department: "", audience }), "nav"),
    ...departmentsOf(store).map(([name]) => choice(name, name === department, () => walked({ brand, department: name, audience }), "nav")),
  );
  $("audiences").replaceChildren(...[["", "All"], ["men", "Men"], ["women", "Women"]].map(([value, label]) => choice(label, value === audience, () => walked({ brand, department, audience: value }))));

  const home = !brand && !department && !audience && view.looking === null;
  $("door").hidden = !home;
  const place = view.looking !== null ? `Mira is looking through${view.looking ? `: ${view.looking}` : " the floor"}` : [audience && `${audience[0].toUpperCase()}${audience.slice(1)}'s`, brand, department].filter(Boolean).join(" · ") || "The floor";
  $("floor-title").textContent = `${place} · ${view.floor.length} pieces`;
  $("audiences").hidden = view.looking !== null;
  $("rack").replaceChildren(...view.floor.slice(0, showCount).map(card));
  $("more").hidden = view.floor.length <= showCount;
  $("more").textContent = `Show more (${view.floor.length - showCount} left)`;

  $("picks").hidden = view.picks === null;
  if (view.picks) {
    $("picks-heading").textContent = view.picks.heading;
    $("picks-items").replaceChildren(...view.picks.pieces.map(card));
  }

  $("piece").hidden = view.open === null;
  if (view.open) {
    const { piece, size } = view.open;
    $("piece-gallery").replaceChildren(
      ...piece.images.map((src, at) => {
        const image = el("img");
        image.alt = at === 0 ? `${piece.title}${piece.color ? ` in ${piece.color}` : ""}` : "";
        image.src = sized(src, 900);
        return image;
      }),
    );
    $("piece-brand").textContent = brandLine(piece);
    $("piece-title").textContent = piece.title;
    $("piece-meta").textContent = [piece.color, money(piece.price)].filter(Boolean).join(" · ");
    $("piece-sizes").replaceChildren(...piece.sizes.map((one) => choice(one, one === size, () => pickedSize(one))));
    $("piece-description").textContent = piece.description;
    $("piece-bag").textContent = view.inBag(piece.id) ? "In your bag · take it out" : piece.sizes.length && !size ? "Add to bag · pick a size" : `Add to bag${size ? ` · ${size}` : ""}`;
    $("piece-ask").hidden = conversation === null;
    $("piece-link").hidden = store.sample === true;
    $("piece-link").href = piece.url;
  }

  $("bag-count").textContent = String(view.bag.length);
  $("bag").hidden = !view.bagOpen;
  $("shade").hidden = view.open === null && !view.bagOpen;
  $("bag-empty").hidden = view.bag.length > 0;
  $("bag-total").textContent = view.bag.length ? `· ${money(view.total)}` : "";
  $("bag-items").replaceChildren(
    ...view.bag.map(({ piece, size }) => {
      const li = el("li");
      li.dataset.piece = piece.id;
      const thumb = el("img");
      thumb.alt = "";
      thumb.src = sized(piece.image, 160);
      const name = el("button", "link", `${piece.brand} ${piece.title}`);
      name.type = "button";
      name.addEventListener("click", () => opened(piece.id));
      const what = el("div", "bag-what");
      what.append(name, el("span", "meta", [piece.color, size ? `size ${size}` : piece.sizes.length ? "pick a size" : ""].filter(Boolean).join(" · ")));
      const drop = el("button", "link", "Remove");
      drop.type = "button";
      drop.addEventListener("click", () => bagged(piece.id));
      li.append(thumb, what, el("span", "cost", money(piece.price)), drop);
      return li;
    }),
  );
  // The made-up floor has no store to check out at.
  const carts = store.sample === true ? [] : view.carts;
  const unsized = carts.flatMap((cart) => cart.unsized);
  $("carts").replaceChildren(
    ...carts
      .filter((cart) => cart.url)
      .map((cart) => {
        const link = el("a", "btn primary", `Checkout at ${cart.brand} · ${cart.count} · ${money(cart.total)}`);
        link.href = cart.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.addEventListener("click", () => report("checkout", { brand: cart.brand, count: cart.count }));
        return link;
      }),
  );
  $("carts-note").hidden = view.bag.length === 0;
  $("carts-note").textContent = store.sample === true
    ? "This is the made-up floor: there is no store to check out at."
    : unsized.length
      ? `Pick a size to check out: ${unsized.map((piece) => piece.title).join(", ")}. Open the piece and tap your size, or tell Mira.`
      : "Each button opens that brand's own store with your pieces in its cart. You pay there.";
  detachCursor?.resample?.();
}

// ───────────────────────────── what the customer does ─────────────────────────────

function opened(id) {
  const note = floor.openPiece(id);
  if (!note) return;
  clearPin();
  render();
  report("open", { piece: id });
  tell(note);
}

function walked(where) {
  const note = floor.walk(where);
  clearPin();
  showCount = PAGE;
  render();
  $("floor").scrollIntoView({ block: "start", behavior: "smooth" });
  report("walk", where);
  tell(note);
}

function pickedSize(size) {
  const note = floor.pickSize(size);
  if (!note) return;
  render();
  report("size", { size });
  tell(note);
}

function bagged(id) {
  const note = floor.toggleBag(id);
  if (!note) return;
  render();
  report("bag", { piece: id });
  tell(note);
}

/**
 * A picture as a small JPEG `data:` URL, for Mira to look at, or
 * null when it cannot be read. 448 px on the long side keeps the tool result
 * well inside one event.
 */
async function photoOf(src, long = 448, waitMs = 6000, pin = null) {
  try {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = sized(src, long);
    // A picture that never arrives must not leave her call unanswered.
    await Promise.race([
      image.decode(),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error("the photo took too long")), waitMs);
      }),
    ]);
    const scale = Math.min(1, long / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const pen = canvas.getContext("2d");
    pen.fillStyle = "#fff";
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(image, 0, 0, canvas.width, canvas.height);
    if (pin && Number.isFinite(pin.x) && Number.isFinite(pin.y)) {
      const px = Math.min(canvas.width - 1, Math.max(0, pin.x * canvas.width));
      const py = Math.min(canvas.height - 1, Math.max(0, pin.y * canvas.height));
      const radius = Math.max(14, Math.round(Math.min(canvas.width, canvas.height) * 0.08));
      pen.save();
      pen.beginPath();
      pen.arc(px, py, radius + 2, 0, Math.PI * 2);
      pen.strokeStyle = "#ffffff";
      pen.lineWidth = 5;
      pen.stroke();
      pen.beginPath();
      pen.arc(px, py, radius, 0, Math.PI * 2);
      pen.strokeStyle = "#1f4d3a";
      pen.lineWidth = 3;
      pen.stroke();
      pen.restore();
    }
    return canvas.toDataURL("image/jpeg", 0.72);
  } catch {
    return null;
  }
}

async function answerCall(live, call) {
  const result = floor.run(call.name, call.arguments);
  if ((call.name === "walk_to" || call.name === "search_store") && !result.isError) showCount = PAGE;
  // Do NOT re-render for read-only cursor/guide tools: replaceChildren() would
  // detach the spotlighted guide target node that guideTo() just attached.
  if (call.name !== "guide_to" && call.name !== "get_cursor_context") render();
  let output = result.output;
  let photo = null;
  if (result.photo) {
    const snap = cursor.snapshot();
    const piece = floor.piece(result.photo);
    const pin = snap.photoPin?.pieceId === result.photo ? snap.photoPin : null;
    if (snap.photoPin && !pin) clearPin();
    const src = (pin && piece?.images?.[pin.photoIndex]) || piece.image;
    photo = await photoOf(src, 448, 6000, pin);
    output += photo ? " Its photo is attached: answer from what you see in it." : " Its photo could not be loaded: answer from the description, and say you could not see it.";
    if (photo && pin) {
      output += ` The customer pointed to the circled spot (${pin.region}) on the photo.`;
    }
  } else if (call.name === "show_pieces" && !result.isError) {
    clearPin();
    $("picks").scrollIntoView({ block: "start", behavior: "smooth" });
  } else if (call.name === "walk_to" && !result.isError) {
    clearPin();
    $("floor").scrollIntoView({ block: "start", behavior: "smooth" });
  } else if (call.name === "checkout" && !result.isError) {
    clearPin();
  }
  report("tool", { name: call.name, arguments: call.arguments, output, isError: result.isError === true, photo: photo ? photo.length : 0 });
  await live.sendToolResult(call.callId, output, { photo, isError: result.isError }).catch(() => {});
}

async function stock() {
  $("toggle").disabled = true;
  $("door-enter").disabled = true;
  try {
    const answer = await fetch("/catalog");
    const body = await answer.json().catch(() => ({}));
    if (!answer.ok) throw new Error(body.error ?? "The store could not be stocked.");
    store = body;
    floor = createFloor(store, { getCursor: () => cursor.snapshot(), guideTo });
    showCount = PAGE;
    $("door-text").textContent = `Mira keeps this floor: ${brandsOf(store).map(([name]) => name).join(", ")}. Step in and she will say hello, show you round, and find the right piece with you.`;
    render();
    status(`${store.pieces.length} pieces on the floor${body.missing?.length ? ` (not ${body.missing.join(", ")} today)` : ""}. Mira is at the door.`);
    report("store", { pieces: store.pieces.length, missing: body.missing ?? [] });
  } catch (error) {
    status(String(error?.message ?? error));
  } finally {
    $("toggle").disabled = store === null;
    $("door-enter").disabled = store === null;
  }
}

// ───────────────────────────── the call ─────────────────────────────

function visitorId() {
  const fresh = () => `concept-${crypto.randomUUID()}`;
  try {
    const kept = localStorage.getItem("concept-store.visitor");
    if (kept && /^concept-[0-9a-f-]{36}$/.test(kept)) return kept;
    const made = fresh();
    localStorage.setItem("concept-store.visitor", made);
    return made;
  } catch {
    return fresh();
  }
}

const media = createAvatarMedia({
  getAvatar: () => conversation?.avatar,
  video: $("video"),
  audio: $("audio"),
  onMissing: (names) => {
    if (conversation !== null) report("media.missing", { missing: names });
  },
});

const sayBox = createSayBox({
  container: $("say-here"),
  getConversation: () => conversation?.raw ?? null,
  placeholder: "or type to Mira",
  onSent: (text) => {
    cursor.flushNow();
    report("typed", { text });
  },
  onProblem: (why) => report("typed.problem", { why }),
});

function setButton(state) {
  const button = $("toggle");
  button.dataset.state = state;
  button.textContent = state === "live" ? "End the call" : state === "waiting" ? "Cancel" : state === "joining" ? "Mira is coming…" : "Talk to Mira";
  button.disabled = state === "joining";
  $("door-enter").disabled = state !== "idle";
  $("door-enter").textContent = state === "live" ? "Mira is with you" : "Come in · talk to Mira";
}

/** A failed start, in words a person can act on. */
function startProblem(error) {
  const text = String(error?.message ?? error);
  const device = error?.device ?? /media access failed: (\w+)/.exec(text)?.[1];
  const reason = error?.reason ?? /media access failed: \w+ ([\w-]+)/.exec(text)?.[1];
  if (device === "microphone") {
    if (reason === "permission-denied") return "Mira needs your microphone. Allow it for this page, then come in again.";
    if (reason === "device-not-found") return "No microphone was found. Plug one in, then come in again.";
    if (reason === "device-in-use") return "Your microphone is busy in another app. Close it, then come in again.";
  }
  if (error?.name === "ActiveSessionError" || /409|active conversations?|as many as your plan|already exists/i.test(text)) {
    return "Mira is with another customer right now. Try again in a minute.";
  }
  if (/429|too many/i.test(text)) return "Too many tries in a row. Wait a few seconds and come in again.";
  return `Mira could not come to the door: ${text}`;
}

function working(on) {
  $("working").hidden = !on;
}

function listen(live) {
  const mine = () => conversation === live;
  unwatch?.();
  unwatch = live.watch({
    toolCall: (call) => {
      if (!mine()) {
        void live.sendToolResult(call.callId, "This call has ended.", { isError: true }).catch(() => {});
        return;
      }
      void answerCall(live, call);
    },
    herWords: (text) => {
      if (!mine()) return;
      working(false);
      // Preserve lastUserTurnText for any in-flight hybrid rescue check; only clear live buffer on next user turn.
      if (heardTurn) lastUserTurnText = heardTurn;
      heardTurn = "";
      recentAvatarWords = `${recentAvatarWords} ${text}`.slice(-500);
      // Her words are heard, not read: the text is kept for drivers and screen readers, and shown under ?debug.
      const box = $("captions");
      box.textContent = `${box.dataset.open === "1" ? box.textContent : ""}${text}`;
      box.dataset.open = "1";
    },
    userWords: (text) => {
      if (!mine()) return;
      heardTurn = `${heardTurn}${text}`;
      lastUserTurnText = heardTurn;
      setHeard(heardTurn);
      report("heard", { text, source: "native" });
    },
    userSpeaking: (on) => {
      if (!mine()) return;
      if (on) {
        clearRescueTimer();
        cursor.flushNow();
        heardTurn = "";
        lastUserTurnText = "";
      }
    },
    micSilent: (silent) => {
      if (!mine()) return;
      alertReasons.silent = silent && !userMuted && speech.getMode() !== "en-locked" ? "No audio is reaching Mira from your microphone. Check your mic selection or mute switch." : "";
      renderAudioAlert();
    },
    network: (quality) => {
      if (!mine()) return;
      alertReasons.network = quality === "poor" || quality === "lost" ? `Connection is ${quality}; audio may cut out.` : "";
      renderAudioAlert();
    },
    micChanged: () => {
      if (!mine()) return;
      void refreshMicDevices();
      syncMicMeter();
    },
    replyEnded: ({ answer }) => {
      if (!mine()) return;
      const box = $("captions");
      if (box.dataset.open === "1" && box.textContent.trim()) report("turn", { who: "mira", text: box.textContent.trim(), answer });
      box.dataset.open = "0";
      if (pendingRetryText && pendingRetryAttempts > 0 && !userMuted && speech.getMode() === "en-locked") {
        const retry = pendingRetryText;
        pendingRetryText = "";
        pendingRetryAttempts = 0;
        void sendEnglishLockedText(retry, { isRetry: true });
      } else {
        pendingRetryText = "";
        pendingRetryAttempts = 0;
      }
    },
    interfaceError: (event) => {
      if (!mine()) return;
      const code = String(event?.error?.code ?? event?.code ?? "unknown");
      const message = String(event?.error?.message ?? event?.message ?? "");
      report("interface.error", { code, message });
      if (
        pendingRetryText &&
        pendingRetryAttempts < 1 &&
        speech.getMode() === "en-locked" &&
        /function_call_outputs_required|active|in_progress/i.test(`${code} ${message}`)
      ) {
        pendingRetryAttempts += 1;
      } else if (/instructions_refused/i.test(code)) {
        alertReasons.speech = "Note refused by session (see ?dev=1 log).";
        renderAudioAlert();
      }
    },
    handedOff: () => {
      if (!mine()) return;
      working(true);
      report("handoff");
    },
    speaking: (on) => {
      if (!mine()) return;
      avatarSpeaking = on;
      $("persona").classList.toggle("talk", on);
      speech.setAvatarSpeaking(on);
      syncInterruptUi();
    },
    change: (event) => {
      if (!mine()) return;
      if (TRACK_EVENTS.includes(event?.type)) {
        media.attach();
        syncMicMeter();
      }
      if (event?.type === "avatar-presented") {
        detachCursor?.resample?.();
        cursor.flushNow({ force: true });
      }
      if (event?.type === "queue-changed") {
        status(event.position > 0 ? `Mira is with another customer. You are number ${event.position} in line.` : "You are next.");
      } else if (event?.type === "state-changed" && event.state === "connected") {
        report("session", { conversation: live.id ?? null });
      } else if (event?.type === "session-ended") {
        report("session.ended", { code: event.endReason ?? null, reason: event.reason });
        ended(stopping === live ? "Mira has stepped away." : `${event.message ?? "The call ended."}`, live);
      }
    },
  });
}

async function start() {
  stopping = null;
  userMuted = false;
  heardTurn = "";
  alertReasons.silent = "";
  alertReasons.network = "";
  alertReasons.speech = "";
  renderAudioAlert();
  setHeard("");
  cursor.reset();
  setButton("joining");
  document.body.dataset.phase = "calling";
  status("Mira is coming to the door…");
  let live = null;
  try {
    const preferredMic = readPref(PREFS.micId, "");
    live = await createMira({ endUserId: visitorId(), microphoneId: preferredMic || undefined });
    conversation = live;
    setButton("waiting");
    listen(live);
    openDevPanelIfAsked(live.raw, { serverLog: "/debug" });
    await live.connect();
    // A session the server ended while it joined: `session-ended` has run `ended()` already.
    if (conversation !== live) return;
    timeline.conversationId = live.id ?? null;
    media.attach();
    media.watch?.();
    await applyAudioMode(live);
    if (conversation !== live) return;
    await refreshMicDevices();
    if (conversation !== live) return;
    setButton("live");
    document.body.dataset.phase = "live";
    status("Mira is with you. Tell her what you are after, or just look round.");
    sayBox.open();
    render();
  } catch (error) {
    report("start.failed", { message: String(error?.message ?? error) });
    if (live !== null && stopping === live) return;
    void live?.end().catch(() => {});
    ended(startProblem(error), live);
  }
}

function ended(why, live = conversation) {
  if (live !== conversation) return;
  audioModeSeq += 1;
  inFlightInterrupt = null;
  unwatch?.();
  unwatch = null;
  clearRescueTimer();
  sayBox.close();
  bargeInMonitor.stop();
  speech.stop();
  micMeter.stop();
  media.reset();
  conversation = null;
  avatarSpeaking = false;
  recentAvatarWords = "";
  pendingRetryText = "";
  pendingRetryAttempts = 0;
  userMuted = false;
  heardTurn = "";
  lastUserTurnText = "";
  setHeard("");
  alertReasons.silent = "";
  alertReasons.network = "";
  renderAudioAlert();
  clearPin();
  clearGuide();
  cursor.reset();
  $("mic-mute").disabled = true;
  $("mic-mute").setAttribute("aria-pressed", "false");
  $("mic-mute").textContent = "Mute";
  syncInterruptUi();
  working(false);
  $("persona").classList.remove("talk");
  setButton("idle");
  document.body.dataset.phase = "idle";
  status(why);
  if (floor) render();
}

function stop() {
  const live = conversation;
  stopping = live;
  void live?.end().catch(() => {});
  ended("Mira has stepped away.", live);
}

// ───────────────────────────── the taps ─────────────────────────────

$("toggle").addEventListener("click", () => {
  const state = $("toggle").dataset.state;
  if (state === "idle" && store) void start();
  else if (state === "live" || state === "waiting") stop();
});

$("door-enter").addEventListener("click", () => {
  if ($("toggle").dataset.state === "idle" && store) void start();
});

$("home").addEventListener("click", () => {
  if (!floor) return;
  walked({});
  scrollTo({ top: 0, behavior: "smooth" });
});

$("more").addEventListener("click", () => {
  showCount += PAGE;
  render();
});

$("piece-close").addEventListener("click", () => {
  floor.closePiece();
  clearPin();
  render();
});

$("piece-bag").addEventListener("click", () => {
  const open = floor.view().open;
  if (open) bagged(open.piece.id);
});

/** The one tap that asks Mira to speak about what the customer is looking at. */
$("piece-ask").addEventListener("click", () => {
  const open = floor.view().open;
  if (!open) return;
  cursor.flushNow();
  const pin = cursor.snapshot().photoPin;
  const spotNote = pin && pin.pieceId === open.piece.id ? ` They pinned the ${pin.region} area on the photo.` : "";
  report("ask", { piece: open.piece.id, spot: spotNote ? pin.region : null });
  tell(`The customer pressed "Ask Mira about this" on the piece that is open (id ${open.piece.id}; never say the id aloud).${spotNote} Hand it to your backend for a closer look, then say what you think of it for them.`, { reply: true });
});

$("cursor-toggle").addEventListener("click", () => {
  const next = !cursor.snapshot().enabled;
  cursor.setEnabled(next);
  writePref(PREFS.cursor, next ? "1" : "0");
  if (next) detachCursor?.resample?.();
  else tell("[cursor] The customer turned cursor sight off.");
});

$("mic-mute").addEventListener("click", () => {
  if (!conversation) return;
  userMuted = !userMuted;
  if (userMuted) {
    clearRescueTimer();
    pendingRetryText = "";
    pendingRetryAttempts = 0;
  }
  void applyAudioMode(conversation);
});

$("mic-interrupt").addEventListener("click", () => {
  void interruptMira("manual");
});

window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !conversation) return;
  const active = document.activeElement;
  if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
  if (!$("piece").hidden || !$("bag").hidden) return;
  void interruptMira("manual");
});

$("headphones-mode").addEventListener("change", () => {
  const checked = $("headphones-mode").checked;
  speech.setHeadphones(checked);
  writePref(PREFS.headphones, checked ? "1" : "0");
  if (conversation) void applyAudioMode(conversation);
});

$("mic-select").addEventListener("change", async () => {
  const deviceId = $("mic-select").value;
  writePref(PREFS.micId, deviceId);
  if (conversation?.user) {
    try {
      await conversation.user.setMicrophone(deviceId || "default");
      alertReasons.speech = "";
    } catch (error) {
      alertReasons.speech = `Could not switch microphone: ${error?.message ?? error}`;
    }
  } else {
    alertReasons.speech = "";
  }
  await refreshMicDevices();
  syncMicMeter();
  if (conversation && speech.getMode() === "en-locked" && !speech.getHeadphones() && !userMuted) {
    void bargeInMonitor.start(deviceId || "");
  }
  renderAudioAlert();
});

$("speech-mode").addEventListener("change", () => {
  const nextMode = $("speech-mode").value;
  alertReasons.speech = "";
  pendingRetryText = "";
  pendingRetryAttempts = 0;
  const ok = speech.setMode(nextMode);
  if (ok) writePref(PREFS.speechMode, speech.getMode());
  renderAudioAlert();
  if (conversation) void applyAudioMode(conversation);
});

$("speech-locale").addEventListener("change", () => {
  const nextLocale = $("speech-locale").value;
  speech.setLocale(nextLocale);
  writePref(PREFS.speechLocale, speech.getLocale());
});

const onDeviceChange = () => {
  void refreshMicDevices();
};
navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);

$("bag-open").addEventListener("click", () => {
  clearPin();
  floor?.setBagOpen(true);
  render();
});

$("bag-close").addEventListener("click", () => {
  floor.setBagOpen(false);
  render();
});

$("shade").addEventListener("click", () => {
  floor.closePiece();
  floor.setBagOpen(false);
  clearPin();
  render();
});

window.addEventListener("beforeunload", () => {
  detachCursor?.();
  navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
  unwatch?.();
  clearRescueTimer();
  bargeInMonitor.stop();
  speech.stop();
  micMeter.stop();
  void conversation?.end().catch(() => {});
});

// Initialize saved preferences and UI before stocking.
cursor.setEnabled(readPref(PREFS.cursor, "1") !== "0");
syncCursorUi();
$("speech-mode").replaceChildren(...VOICE_MODES.map(([code, label]) => new Option(label, code)));
$("speech-locale").replaceChildren(...SPEECH_LOCALES.map(([code, label]) => new Option(label, code)));
$("speech-locale").value = speech.getLocale();
$("speech-mode").value = speech.getMode();
$("headphones-mode").checked = speech.getHeadphones();
$("speech-locale").disabled = speech.getMode() === "native";
$("headphones-mode").disabled = speech.getMode() === "native";
if (!speech.isEnglishLockedSupported()) {
  for (const opt of $("speech-mode").options) {
    if (opt.value !== "native") opt.textContent = `${opt.textContent} (unsupported)`;
  }
}
void refreshMicDevices();

document.body.classList.toggle("debug", DEBUG);
if (DEBUG) {
  $("debug").hidden = false;
  $("debug").open = query.has("debug");
}

await stock();

if (floor) {
  detachCursor = attachCursorTracking({ root: document, floor: () => floor, controller: cursor });
}

if (DEMO && floor) {
  const [first, second, third] = store.pieces;
  floor.run("show_pieces", { ids: [first, second, third].filter(Boolean).map((piece) => piece.id), heading: "For a cold, wet commute" });
  floor.run("bag", { id: first.id, size: first.sizes[0] ?? "", in: true });
  if (second) floor.run("bag", { id: second.id, in: true });
  if (DEMO === "bag") floor.run("checkout", {});
  else floor.run("look_closer", { id: first.id });
  render();
  $("captions").textContent = "Welcome in. We've a few good coats on the floor today; what brings you by?";
}
