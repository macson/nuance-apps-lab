# Nuance Labs Learnings & Open-Source Blueprint (Mini-Nuplex)

> **Date:** 2026-12-27  
> **Source experiment:** Building & iterating on **The Concept Store** (`nuance-apps-lab/apps/concept-store`) with real-time spatial cursor sight, directional click guidance, voice diagnostics, and smooth barge-in interruption.  
> **Target open-source project:** **Mini-Nuplex** (`nuance-lab-poc`: `Ditto-TalkingHead` TRT + `Orpheus-TTS 3B` + `Faster-Whisper tiny.en` CUDA + `Qwen` / BYO LLM).

---

## Part 1 — Hands-On Lessons Learned (The Concept Store Iterations)

### 1. Spatial Cursor Sight Without Video Streaming
Streaming raw screen video or pixel coordinates every frame wastes bandwidth and gives LLMs poor geometric understanding. **Semantic DOM telemetry + precomputed geometry** works dramatically better:

- **Cover *every* screen region — including empty space:** Leaving elements unmapped (like open product photos, headers, card gaps, or empty background) creates dead zones that wipe the AI's context. Map viewport coordinates into crisp zones (`top-right corner`, `middle-left`, `center`, etc.) and report directional hints to the nearest visible key buttons (`Close button is in top-right corner (move far right and up)`).
- **Precompute directions in JavaScript — never ask the LLM to do pixel math:** A pure helper (`directionToRect(point, rect, viewport)`) converts raw pixels into `"move far right and up toward the top-right corner"` or `"right on it, ready to click"`. The LLM just speaks natural English.
- **Anti-spam + zero-latency sync:**
  - Use a short dwell debounce (~380 ms) + rate limit (~1.1 s) + deduplication while sweeping.
  - Add a **240 ms gap-flicker grace** when crossing empty margins between product cards so context doesn't blink on and off.
  - **Flush immediately on speech onset** (`userSpeaking`) and before sending typed/STT turns so *"how does this one fit?"* always resolves to the exact item under the cursor.
  - Call `document.elementFromPoint(lastX, lastY)` to **re-sample a stationary cursor** after re-renders, call connect, or toggling cursor sight back on.
- **Gate "sent" state on real connection:** Never mark a note as sent (`lastSentKey`) when disconnected — otherwise hovering before `connect()` silently drops the first note.
- **Inline photo spot-pinning beats live screen share:** Clicking a spot on a product photo drops a ring, records `photoIndex` (crucial for multi-image galleries!), and draws a high-contrast circle onto the exact JPEG frame sent inside the tool result (`input_image`).
- **Always expose a live UI readout (`Mira sees: ...`):** Makes silent context immediately debuggable for both users and developers.

### 2. Active Click Guidance (`guide_to`) Pitfalls & Fixes
- **Never re-render after spotlighting a DOM node:** Calling `render()` (`replaceChildren()`) right after attaching a `.guide-target` highlight detaches the freshly spotlighted element for rebuilt lists (`brand`, `department`, `piece`, `size`, `checkout`). Skip `render()` on read-only cursor/guide tools.
- **Respect modal occlusion & scroll *instantly* before measuring:** Check whether `#piece` or `#bag` overlays are open before spotlighting background header/floor elements, and run `scrollIntoView({ block: "nearest", behavior: "instant" })` before calling `getBoundingClientRect()` (smooth scroll returns stale pre-scroll coordinates!).
- **Add exit hysteresis + cooldown + handoff guard on arrival speech:** Use a wider exit pad (`entry + 10 px`) and a cooldown (~1 s) so jittering on a button border never fires repeated *"click now"* prompts. Also verify the AI isn't mid-handoff before triggering `reply: true`.

### 3. Prompt Architecture Pitfalls
- **Top-of-prompt instructions override bottom instructions:** Leaving `"You cannot see the floor yourself."` near the top caused Mira to ignore cursor rules near the bottom, deny she could see the cursor, and trigger slow redundant backend tool calls. Moving cursor sight ownership to the top made her answer *"what am I pointing at?"* **instantly with zero tool round-trip**.
- **Eliminate deflection-inviting wording:** Overly cautious lines (*"if unclear, ask again"*, *"if off-topic, come back to the floor"*) caused the persona to play dumb on meta questions like *"can you see my cursor?"*.
- **Strict printable-ASCII invariant on API prompts & tool results:** Dynamic UI strings like `"Checkout at Brand · 1 · $120"` contain Unicode middots (`·`), em-dashes, or curly quotes that can trigger API refusals. Pass every prompt, `[cursor]` note, `[heard]` note, and tool response through a strict ASCII sanitizer (`plain()`).
- **Namespace app telemetry clearly:** Prefix quiet context lines (`[cursor]`, `[heard]`) so the model reliably separates live app state from spoken user turns — and instruct it never to read prefixes or internal IDs aloud.

### 4. Voice Recognition & Smooth Barge-In Trade-Offs
- **Why raw speech-to-speech audio diverges from visible transcripts:** In cloud full-duplex voice APIs, the audio persona hears raw microphone audio while the `Heard:` caption comes from a parallel ASR model. So captions can look right while the audio model still mishears a clipped syllable — and **Windows Bluetooth Hands-Free (HFP, 8 kHz narrowband)** mics are the #1 trigger for multilingual ASR misclassifying accented English as another language.
- **Why naive full-pause browser STT destroys conversational feel:**
  1. Muting the live mic kills native full-duplex barge-in.
  2. Stopping browser STT whenever the AI speaks blocks cutting in mid-sentence.
  3. Sending no explicit interrupt event lets the AI finish her whole reply.
  4. Waiting for Chrome's `isFinal` adds ~1.5–1.8 s of dead air per turn.
- **The winning architecture — 3 selectable modes + manual cut-in:**
  - **`hybrid` (Default — Native + English Assist):** Keep the full-duplex WebRTC mic **live** for effortless native barge-in. Run locale-locked browser English STT quietly in parallel; only if the native transcript comes back empty, non-ASCII, or `< 45%` word overlap, send a `[heard] ...` note with `{ whileSpeaking: "revise" }`.
  - **`en-locked` (Zero non-English hallucinations + Fast Barge-In):** Mute raw mic before starting STT, keep STT alive on headphones (`headphones: true`) with an echo-phrase filter (`isLikelyAvatarEcho`), fire **`session.output_audio.interrupt`** immediately on real multi-word or command speech, commit stable interim speech at **650 ms** with **word-aligned prefix dedup** (never substring `.includes()` — that swallows `"no"`, `"back"`, `"show me"`!), and guard speaker users with a `+12 dB` acoustic gate (`createBargeInMonitor`).
  - **Manual instant cut-in:** Dedicated `Interrupt` button + `Escape` hotkey for zero-friction stop in any mode.
- **Critical async safety lessons:**
  - Always guard async audio mode switches with a **monotonic sequence counter** (`audioModeSeq`) so rapid toggles never leak an orphaned `MediaStreamTrack` or accidentally unmute the raw mic in `en-locked` mode.
  - Track `inFlightInterrupt` promise so a final turn waits for `interrupt()` to settle before calling `sendText()`.
  - Keep `lastUserTurnText` separate from the live `heardTurn` buffer so the AI's fast reply doesn't wipe native text before a 360 ms rescue timer checks it.
  - Only arm speaker barge-in bypass (`bargeInActive`) when the AI is *actually* speaking — never after an idle manual interrupt.

### 5. Why the Agentic Iteration Loop Paid Off
Every single iteration caught real bugs that unit tests alone wouldn't have spotted:
- **Playwright E2E** caught the missing `/favicon.ico` 404, verified empty-space hover, `guide_to` spotlight/arrival/clear, and confirmed the expanded Audio & Voice dock stayed scrollable inside a `390×844` mobile viewport.
- **Independent read-only code review** caught high-severity races before live testing:
  - Missing post-`await` cancellation guards in `start()`.
  - Dual-mic race (starting STT before `await user.muteAudio()`).
  - `answerCall()` calling `render()` right after `guide_to` and wiping its own spotlight!
  - `hybrid` rescue racing against `herWords` clearing `heardTurn`.
  - Character-level substring dedup swallowing short follow-up commands (`"no"`, `"back"`, `"show me"`).
  - Missing `audioModeSeq` guard risking orphaned mic tracks.
  - Stale `photoPin` / missing `photoIndex` for gallery images #2–#4.

---

## Part 2 — Standout Features & Patterns from Nuance Labs (`nuance-apps-lab`)

| Pattern / Feature | Where Seen in `nuance-apps-lab` | Why It Matters |
| :--- | :--- | :--- |
| **Voice Face vs. Tool/Thinking Brain split** | `walkthrough/server.mjs` (`delegation: { type: "client" }`) vs `concept-store` (`responses`) | Keep the real-time face & voice super fast and conversational while offloading heavy reasoning, code reading, or guaranteed tool execution to a stronger LLM (Claude / GPT / Qwen / DeepSeek). |
| **4 clean session control primitives** | `docs/concepts.md`, `concept-store/src/mira.js`, `walkthrough/src/call.js` | (1) `onToolCall`/`sendToolResult` (with `{ reply: false }` silent UI updates & `input_image` parts), (2) `append("thinking", text, { whileSpeaking: "revise" })`, (3) `session.output_audio.interrupt` (`hush`), (4) `response.create`. |
| **Page owns state; persona narrates** | All apps (`src/tools/` pure state machines) | Deterministic, testable, zero-hallucination UI state with no DOM/network inside tool handlers. Tool outputs tell the persona exact facts + next beat. |
| **Server-fixed tools & prompts** | `packages/token-server` | Prompts and tool schemas are locked at session creation; browser inputs never get interpolated into system prompts (strong prompt-injection boundary). |
| **Echo-guarded dual-track acoustic gate** | `apps/workroom/src/session/mic.js` | Measures *both* user mic dB and avatar playback dB every 20 ms (`roomDb` adaptive floor + `+12 dB` echo guard + `400 ms` playback hang) so barge-in works cleanly even on speakers. |
| **Two-pose stage + Vanishing Pen** | `apps/workroom` (`Flat` vs `Depth` stage, `src/pen/pen.js`) | Visualizes attention: flat when talking, tilted back when working; temporary fading pen strokes translate straight into semantic `[note]` context for *"this"* / *"that"*. |
| **WebGL green-screen compositing** | `apps/hard-talk/src/backdrop.js` + `packages/green-screen` | Real-time chroma-key shader with spill suppression & room light wrap over a lens-blurred backdrop makes an avatar feel physically *inside* any app scene (office, shop, cockpit). |
| **Factual quote verification** | `apps/hard-talk` (`show_debrief`) | Checks every quoted sentence against actual stored user turns and flags paraphrases so the AI never gaslights the user about what they said. |
| **Shared multi-altitude workspace + phone companion** | `apps/walkthrough` (`Map · Flow · Code` + LAN phone view) | Explicit handoff of who drives the UI ("mine vs. hers") plus second-screen control on phone/tablet while the avatar runs on desktop. |
| **Zero-key `?demo=` + `?dev=1` + `play.mjs`** | `concept-store`, `hard-talk`, `workroom` | Every UI state is previewable without spending API credits, every live event/tool/transcript is inspectable in-page, and a Playwright script drives repeatable end-to-end checks. |

---

## Part 3 — Open-Source Blueprint for Mini-Nuplex (`nuance-lab-poc`)

Our open-source L4 stack already hits **505 ms TTFA**, **25–27 FPS concurrent video**, **2.8–4.1 ms barge-in**, and **291 ms GPU `tiny.en` STT** (Round 7 in `BENCHMARK_LOG.md`). Adding the patterns above unlocks full Nuance-class app UX — **and beats cloud APIs in 4 major areas**:

1. **Forced English STT at the source:** Setting `language="en"` on `Faster-Whisper tiny.en` (`cuda float16`) completely eliminates non-English hallucination — no browser STT fallback hack needed!
2. **Ultra-fast 3 ms barge-in:** Cancelling the local `Orpheus-TTS` + `Ditto` queue inside our own server is **~30–100× faster** than a cloud round-trip.
3. **Zero hidden persona prompt overrides:** We control the *entire* system prompt with zero opaque platform safety/deflection layer sitting above it.
4. **Full local vision + BYO model:** Plug any local/cloud LLM (`Qwen`, `Claude`, `Codex`, `Venice`) and multimodal model directly into tool calls and annotated screenshot/cursor crops.

### Dual-Loop Open-Source Architecture

```mermaid
flowchart LR
  subgraph Browser["Web Client (UI + Spatial Telemetry)"]
    UI["App UI & Pure Tool State"]
    Cursor["Spatial Cursor + Vanishing Pen + Photo Pin"]
    Gate["Dual-Track Mic Gate (Mic dB vs Avatar dB)"]
    GL["WebGL Chroma-Key Backdrop (Optional)"]
  end

  subgraph FastLoop["Mini-Nuplex Fast Loop (L4 GPU)"]
    STT["Faster-Whisper tiny.en (CUDA, language='en')"]
    VoiceLLM["Voice Persona LLM (Fast stream, sees [cursor]/[state])"]
    TTS["Orpheus-TTS 3B + SNAC (Interruptible queue)"]
    Face["Ditto-TalkingHead TRT (25-27 FPS, 3ms flush)"]
  end

  subgraph BrainLoop["Async Tool & Vision Brain (BYO LLM)"]
    Router["Tool Router (JSON Schema, immutable server list)"]
    Vision["VLM / Annotated Image Crop Inspector"]
  end

  Gate -- "PCM / WebRTC" --> STT
  Gate -- "barge_in (3ms)" --> TTS
  Gate -- "barge_in (3ms)" --> Face
  STT --> VoiceLLM
  Cursor -- "[cursor] / [pen] quiet append" --> VoiceLLM
  UI -- "state & tool results ({reply:false})" --> VoiceLLM
  VoiceLLM -- "delegate tool" --> Router
  Router -- "onToolCall" --> UI
  UI -- "photo + circle pin" --> Vision
  Vision --> VoiceLLM
  VoiceLLM --> TTS --> Face --> GL
```

### Feature Mapping Table (Nuance Labs -> Mini-Nuplex Open Source)

| Capability | Mini-Nuplex Open-Source Equivalent |
| :--- | :--- |
| `session.output_audio.interrupt` | WebSocket `{ type: "interrupt" }` -> flush `Orpheus` TTS queue + `Ditto` `aud_feat` buffer (`~3 ms` cut, already benchmarked!) |
| `append("thinking", ..., { whileSpeaking: "revise" })` | Append `[cursor]` / `[pen]` / `[state]` system note into the active `context` list; if `while_speaking == "revise"`, cancel current TTS sentence and re-generate from updated context |
| `onToolCall` / `sendToolResult({ reply: false })` | JSON-schema tool dispatch over WebSocket/data channel; silent UI updates inject into context without triggering TTS |
| `input_image` tool vision | Attach base64 JPEG crop (with cursor/pin ring drawn on canvas) to a VLM (`Qwen2.5-VL` / `MiniCPM-V` / cloud VLM) or feed its visual summary to the voice LLM |
| Dual-track echo-safe barge-in | Port Workroom's `createGate` + `createPlayback` directly into `nuance-lab-poc/src/` (no cloud dependency) |
| English-locked zero-hallucination STT | Already solved natively via `Faster-Whisper tiny.en` with `language="en"` + VAD + tight endpointing |
| Spatial cursor sight + `guide_to` | Reuse `apps/concept-store/src/cursor.js` pure helpers verbatim (`screenRegion`, `directionToRect`, `describeCursorTarget`, `createCursorController`)! |
| Green-screen office/shop backdrop | Render `Ditto-TalkingHead` over solid green (or alpha mask from its existing segmentation/putback pass!) + WebGL spill-suppression shader |
| Dev panel & zero-GPU UI demos | Add `?dev=1` event/tool/latency drawer (`TTFA`, `STT ms`, `barge-in ms`, `[cursor]` feed) + `?demo=` scripted mode |

### Recommended Next-Step Roadmap for `nuance-lab-poc`
1. **Phase 1 — Protocol & Control Plane (1–2 days):** Standardize Mini-Nuplex's WebSocket events to match the 4 clean primitives (`tool_call`/`tool_result`, `context.append` with `while_speaking: "revise"`, `interrupt`, `response.create`) and port the pure `cursor.js` + `createGate`/`createPlayback` modules.
2. **Phase 2 — Dual-Model Brain & Vision (2–3 days):** Split fast conversational turns (fast local Qwen / low-latency model) from heavy tool/vision calls (BYO larger LLM or VLM), adding clickable photo-pin / screen-crop inspection and `guide_to` UI spotlighting.
3. **Phase 3 — Stage Presence & Tooling (2–3 days):** Add `?dev=1` live inspector (showing `STT ms`, `TTFA`, `FPS`, tool trace, and `[cursor]` notes), optional WebGL alpha/green-screen compositing over custom app scenes, and a reusable Playwright benchmark harness.
