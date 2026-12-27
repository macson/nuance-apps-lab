import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { createHandler } from "../server.mjs";
import { buildStore, piecesOf } from "../src/catalog.js";
import { createCursorController, describeCursorTarget, directionToRect, regionLabel, screenRegion } from "../src/cursor.js";
import { toolInstructions, voicePrompt } from "../src/prompt.js";
import { SAMPLE_BRANDS } from "../src/sample.js";
import {
  VOICE_MODES,
  createBargeInGate,
  createSpeechController,
  isLikelyAvatarEcho,
  isLowBandwidthBluetoothMic,
  needsEnglishRescue,
  normalizeSpokenText,
} from "../src/speech.js";
import { TOOLS } from "../src/tools/definitions.js";
import { createFloor } from "../src/tools/handlers.js";

const ASCII_ONLY = /^[\x09\x0a\x0d\x20-\x7e]+$/;

function makeSampleStore() {
  return { ...buildStore(SAMPLE_BRANDS.map(([host, name, products]) => piecesOf(host, { name, lines: [] }, products))), sample: true };
}

function fakeTimerHarness() {
  let time = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    now: () => time,
    setTimer(fn, ms) {
      const id = nextId++;
      tasks.set(id, { fn, at: time + ms });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const end = time + ms;
      for (;;) {
        let soonestId = null;
        let soonest = null;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= end && (!soonest || task.at < soonest.at)) {
            soonestId = id;
            soonest = task;
          }
        }
        if (!soonest) break;
        tasks.delete(soonestId);
        time = soonest.at;
        soonest.fn();
      }
      time = end;
    },
  };
}

class FakeSpeechRecognition {
  static instances = [];
  constructor() {
    this.lang = "";
    this.continuous = false;
    this.interimResults = false;
    this.maxAlternatives = 1;
    this.started = false;
    this.aborted = false;
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    FakeSpeechRecognition.instances.push(this);
  }
  start() {
    this.started = true;
  }
  abort() {
    this.aborted = true;
    this.started = false;
    this.onend?.();
  }
  emitResult(transcript, isFinal = true) {
    this.onresult?.({
      resultIndex: 0,
      results: [{ isFinal, 0: { transcript } }],
    });
  }
}

test("prompts stay pure ASCII, authorize live cursor sight directly, and forbid language deflection", () => {
  const store = makeSampleStore();
  const voice = voicePrompt(store);
  const tools = toolInstructions(store);

  assert.match(voice, ASCII_ONLY, "voicePrompt must contain only printable ASCII");
  assert.match(tools, ASCII_ONLY, "toolInstructions must contain only printable ASCII");
  assert.doesNotMatch(voice, /You cannot see the floor yourself/i);
  assert.match(voice, /CAN see where the customer's cursor is in real time/i);
  assert.match(voice, /\[cursor\]/);
  assert.match(voice, /without handing off to your backend/i);
  assert.match(voice, /click now/i);
  assert.match(voice, /always speaking English/i);
  assert.match(voice, /never pretend you did not understand/i);
  assert.match(voice, /\[heard\]/);
  assert.match(tools, /get_cursor_context/);
  assert.match(tools, /guide_to/);
  assert.match(tools, /rather than treating it as another language/i);
});

test("screenRegion and directionToRect compute accurate spatial directions", () => {
  assert.equal(screenRegion(0.92, 0.08), "top-right corner");
  assert.equal(screenRegion(0.08, 0.92), "bottom-left corner");
  assert.equal(screenRegion(0.5, 0.5), "center");

  const vp = { width: 1000, height: 800 };
  const closeRect = { left: 900, top: 20, width: 60, height: 32 };
  const fromCenter = directionToRect({ x: 500, y: 400 }, closeRect, vp);
  assert.equal(fromCenter.arrived, false);
  assert.equal(fromCenter.zone, "top-right corner");
  assert.match(fromCenter.move, /right/i);
  assert.match(fromCenter.move, /up/i);

  const arrived = directionToRect({ x: 930, y: 36 }, closeRect, vp);
  assert.equal(arrived.arrived, true);
  assert.match(arrived.text, /click/i);

  const slightlyLeft = directionToRect({ x: 560, y: 400 }, { left: 480, top: 380, width: 40, height: 40 }, vp);
  assert.equal(slightlyLeft.arrived, false);
  assert.match(slightlyLeft.move, /slightly left/i);
});

test("tool definitions include 8 valid function tools; get_cursor_context and guide_to work", () => {
  assert.equal(TOOLS.length, 8);
  assert.ok(TOOLS.length <= 16);
  const names = new Set(TOOLS.map((t) => t.name));
  for (const name of ["search_store", "show_pieces", "look_closer", "walk_to", "bag", "checkout", "get_cursor_context", "guide_to"]) {
    assert.ok(names.has(name), `missing tool ${name}`);
  }
  for (const tool of TOOLS) {
    assert.equal(tool.type, "function");
    assert.equal(tool.parameters?.type, "object");
  }

  const store = makeSampleStore();
  const [first] = store.pieces;
  let snap = null;
  const floor = createFloor(store, {
    getCursor: () => snap,
    guideTo: ({ target }) => ({ output: `Spotlighting ${target} in the top-right corner.` }),
  });

  const emptyRes = floor.run("get_cursor_context", {});
  assert.equal(emptyRes.isError, undefined);
  assert.match(emptyRes.output, /not currently on a specific piece/i);

  floor.openPiece(first.id);
  snap = {
    enabled: true,
    pointer: { region: "middle-left", xNorm: 0.2, yNorm: 0.5 },
    target: { summary: `empty space (middle-left)`, pieceId: null },
    hints: ["Close button is in top-right corner (far right and up)"],
    photoPin: { pieceId: first.id, region: "top-left" },
  };
  const richRes = floor.run("get_cursor_context", {});
  assert.match(richRes.output, /middle-left/);
  assert.match(richRes.output, /Close button is in top-right corner/);
  assert.match(richRes.output, /top-left/);
  assert.match(richRes.output, /Open piece page:/);

  const guideRes = floor.run("guide_to", { target: "close" });
  assert.equal(guideRes.isError, undefined);
  assert.match(guideRes.output, /top-right corner/i);

  // Respects cursor sight disabled
  snap = { enabled: false, target: null, photoPin: null };
  assert.match(floor.run("get_cursor_context", {}).output, /turned off/i);

  // Regression check: search_store and bag still work
  assert.match(floor.run("search_store", { query: "hoodie" }).output, /Hoodie/i);
  assert.match(floor.run("bag", { id: first.id, size: first.sizes[0], in: true }).output, /Put in the bag/i);
});

test("cursor controller gates on connection, tracks empty space, debounces, pins photo, and fires guide arrival", () => {
  const clock = fakeTimerHarness();
  const notes = [];
  const arrivals = [];
  let connected = false;

  const controller = createCursorController({
    isConnected: () => connected,
    onNote: (note) => notes.push(note),
    onGuideArrival: (note) => arrivals.push(note),
    dwellMs: 380,
    minGapMs: 1100,
    guideGapMs: 1000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // Hovering while disconnected updates state but must NOT drop/mark as sent
  controller.setPointer({ x: 200, y: 400, xNorm: 0.2, yNorm: 0.5, hints: ["Close button is in top-right corner"] });
  controller.point({ kind: "space", xNorm: 0.2, yNorm: 0.5, screenRegion: "middle-left", hints: ["Close button is in top-right corner"] });
  clock.advance(1000);
  assert.equal(notes.length, 0);
  assert.equal(controller.snapshot().target?.kind, "space");

  // Once connected, forced flush delivers the [cursor] empty-space note
  connected = true;
  assert.equal(controller.flushNow({ force: true }), true);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^\[cursor\] /);
  assert.match(notes[0], /empty space/i);
  assert.match(notes[0], /Close button is in top-right corner/);
  assert.match(notes[0], ASCII_ONLY);

  // Fast sweep across card A -> card B emits only card B
  controller.point({ kind: "piece", pieceId: "c111111", label: "Northline Field Jacket, $320", place: "the floor", screenRegion: "middle-left" });
  clock.advance(150);
  controller.point({ kind: "piece", pieceId: "c222222", label: "Slow Coast Hoodie, $150", place: "Mira's picks", screenRegion: "center" });
  clock.advance(1200);
  assert.equal(notes.length, 2);
  assert.match(notes[1], /c222222/);
  assert.match(notes[1], ASCII_ONLY);

  // Active click guidance fires arrival note once on transition to arrived=true
  controller.setGuide({ key: "close:", label: "Close button", direction: { zone: "top-right corner", move: "right and up", text: "move right and up toward the top-right corner", arrived: false } });
  clock.advance(1200);
  controller.updateGuideProgress({ zone: "top-right corner", move: "slightly right", text: "move slightly right toward the top-right corner", arrived: false });
  assert.equal(notes.length, 3);
  assert.match(notes[2], /Guiding to Close button/);

  controller.updateGuideProgress({ zone: "top-right corner", move: "", text: "right on it, ready to click", arrived: true });
  assert.equal(arrivals.length, 1);
  assert.match(arrivals[0], /click now/i);
  // Repeating arrived=true does not spam
  controller.updateGuideProgress({ zone: "top-right corner", move: "", text: "right on it, ready to click", arrived: true });
  assert.equal(arrivals.length, 1);

  // Photo pin records photoIndex and deduplicates repeat clicks
  assert.equal(regionLabel(0.1, 0.1), "top-left");
  const pin = controller.pinPhoto({ pieceId: "c333333", pieceLabel: "Stillform Coat, $420", photoIndex: 2, x: 0.12, y: 0.18 });
  assert.equal(pin.region, "top-left");
  assert.equal(pin.photoIndex, 2);
  const countAfterPin = notes.length;
  clock.advance(500);
  controller.pinPhoto({ pieceId: "c333333", pieceLabel: "Stillform Coat, $420", photoIndex: 2, x: 0.12, y: 0.18 });
  assert.equal(notes.length, countAfterPin);

  // Reset clears current, photoPin, and guide
  controller.reset();
  assert.equal(controller.snapshot().photoPin, null);
  assert.equal(controller.snapshot().target, null);
  assert.equal(controller.snapshot().guide, null);

  assert.equal(describeCursorTarget(null), null);
  assert.equal(describeCursorTarget({ kind: "piece" }), null);
});

test("speech helpers support smooth barge-in, echo guard, early commit, and English rescue", () => {
  assert.equal(VOICE_MODES.length, 3);
  assert.equal(isLowBandwidthBluetoothMic("Headset (AirPods Pro Hands-Free AG Audio)"), true);
  assert.equal(isLowBandwidthBluetoothMic("WH-1000XM5 HFP"), true);
  assert.equal(isLowBandwidthBluetoothMic("Blue Yeti Stereo Microphone"), false);
  assert.equal(normalizeSpokenText("  show me   that jacket \n "), "show me that jacket");

  // Echo guard catches Mira's own phrase but allows real user interruptions
  assert.equal(isLikelyAvatarEcho("waxed field jacket in olive", "I like the Northline waxed field jacket in olive for rain"), true);
  assert.equal(isLikelyAvatarEcho("wait", "please wait a moment while I check"), false);
  assert.equal(isLikelyAvatarEcho("stop", "I would not stop there"), false);
  assert.equal(isLikelyAvatarEcho("show me the grey hoodie", "Welcome in to The Concept Store"), false);

  // Hybrid rescue triggers on empty, non-ASCII, or low-overlap transcripts only
  assert.equal(needsEnglishRescue("", "show me the olive jacket"), true);
  assert.equal(needsEnglishRescue("你好", "show me the olive jacket"), true);
  assert.equal(needsEnglishRescue("banana potato", "show me the olive jacket"), true);
  assert.equal(needsEnglishRescue("show me the olive jacket", "show me the olive jacket"), false);

  // Acoustic barge-in gate ignores speaker bleed under echo guard and triggers on user speech
  const gate = createBargeInGate({ gateMs: 120, cooldownMs: 500, openDb: -42, marginDb: 12, echoGuardDb: 12 });
  assert.equal(gate.step({ db: -35, t: 0, avatarPlaying: true }), null);
  assert.equal(gate.step({ db: -35, t: 200, avatarPlaying: true }), null);
  assert.equal(gate.step({ db: -24, t: 300, avatarPlaying: true }), null);
  assert.equal(gate.step({ db: -24, t: 430, avatarPlaying: true }), "barge-in");

  const unsupported = createSpeechController({ SpeechRecognitionCtor: null });
  assert.equal(unsupported.isEnglishLockedSupported(), false);
  assert.equal(unsupported.setMode("en-locked"), false);

  // en-locked + headphones=true stays alive during avatar speech, fires barge-in, early-commits, and dedups late isFinal
  FakeSpeechRecognition.instances.length = 0;
  let clock = fakeTimerHarness();
  let finals = [];
  let interims = [];
  let bargeIns = [];
  let controller = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    initialMode: "en-locked",
    initialLocale: "en-SG",
    initialHeadphones: true,
    getRecentAvatarText: () => "Welcome to The Concept Store",
    onInterim: (t) => interims.push(t),
    onFinal: (t) => finals.push(t),
    onBargeIn: (t) => bargeIns.push(t),
    earlyCommitMs: 650,
    dedupWindowMs: 2500,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  controller.start();
  let rec = FakeSpeechRecognition.instances[0];
  assert.equal(rec.lang, "en-SG");
  controller.setAvatarSpeaking(true);
  assert.equal(rec.aborted, false, "headphones mode must keep STT alive while Mira speaks");

  rec.emitResult("show me hoodies", false);
  assert.equal(bargeIns.length, 1, "speaking over Mira should trigger instant barge-in");
  clock.advance(700);
  assert.deepEqual(finals, ["show me hoodies"], "stable interim should early-commit after 650ms");

  // Delayed Chrome isFinal for same utterance must NOT emit a duplicate
  const latestRec = FakeSpeechRecognition.instances.at(-1);
  latestRec.emitResult("show me hoodies", true);
  assert.deepEqual(finals, ["show me hoodies"]);

  // Genuine short follow-up commands within dedup window must NOT be swallowed by substring dedup
  latestRec.emitResult("no", true);
  latestRec.emitResult("back", true);
  assert.deepEqual(finals, ["show me hoodies", "no", "back"]);

  // Single-word non-command interim ("uh") must NOT trigger barge-in
  bargeIns.length = 0;
  clock.advance(1000);
  controller.setAvatarSpeaking(true);
  latestRec.emitResult("uh", false);
  assert.equal(bargeIns.length, 0);
  controller.stop();

  // headphones=false pauses while Mira speaks, wakes on triggerBargeIn(), and keeps speaker guard next turn
  FakeSpeechRecognition.instances.length = 0;
  clock = fakeTimerHarness();
  finals = [];
  interims = [];
  controller = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    initialMode: "en-locked",
    initialLocale: "en-SG",
    initialHeadphones: false,
    onInterim: (t) => interims.push(t),
    onFinal: (t) => finals.push(t),
    resumeDelayMs: 220,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  controller.start();
  const firstRec = FakeSpeechRecognition.instances[0];
  // Calling triggerBargeIn while NOT speaking must NOT disable echo guard for the next turn
  controller.triggerBargeIn();
  controller.setAvatarSpeaking(true);
  assert.equal(firstRec.aborted, true, "speaker mode must pause STT while Mira speaks even after idle triggerBargeIn");
  controller.triggerBargeIn();
  assert.equal(FakeSpeechRecognition.instances.length, 2, "triggerBargeIn wakes STT immediately while speaking");

  // Stale onend callback must not interfere
  firstRec.onend?.();
  clock.advance(1000);
  assert.equal(FakeSpeechRecognition.instances.length, 2);

  // Mixed final + trailing interim preserves trailing interim
  interims.length = 0;
  finals.length = 0;
  const secondRec = FakeSpeechRecognition.instances[1];
  secondRec.onresult?.({
    resultIndex: 0,
    results: [
      { isFinal: true, 0: { transcript: "show me coats" } },
      { isFinal: false, 0: { transcript: "in medium" } },
    ],
  });
  assert.deepEqual(finals, ["show me coats"]);
  assert.equal(interims.at(-1), "in medium");

  controller.setMode("native");
  assert.equal(interims.at(-1), "");
  controller.stop();
});

test("server health and catalog routes expose 8 tools including get_cursor_context and guide_to", async () => {
  const handle = createHandler({ stores: "sample", apiKey: "dummy-test-key" });
  const callRoute = (url) =>
    new Promise((resolve) => {
      const req = Object.assign(Readable.from([]), { url, method: "GET", headers: {} });
      let status = 200;
      const chunks = [];
      const res = {
        writeHead(code) {
          status = code;
        },
        end(data) {
          if (data) chunks.push(Buffer.from(data));
          resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        },
      };
      void handle(req, res);
    });

  const health = await callRoute("/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.tools.length, 8);
  assert.ok(health.body.tools.includes("get_cursor_context"));
  assert.ok(health.body.tools.includes("guide_to"));

  const catalog = await callRoute("/catalog");
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.pieces.length, 12);
});
