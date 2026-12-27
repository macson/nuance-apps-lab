/**
 * Smooth barge-in interruption, hybrid English-assist STT, microphone health,
 * and level metering for The Concept Store.
 *
 * Pure helpers (`VOICE_MODES`, `SPEECH_LOCALES`, `isLowBandwidthBluetoothMic`,
 * `normalizeSpokenText`, `isLikelyAvatarEcho`, `needsEnglishRescue`, `levelDb`,
 * `createBargeInGate`, `createSpeechController`) run in Node without a DOM.
 */

export const SPEECH_LOCALES = Object.freeze([
  ["en-US", "English (US)"],
  ["en-SG", "English (SG)"],
  ["en-GB", "English (UK)"],
  ["en-AU", "English (AU)"],
]);

export const VOICE_MODES = Object.freeze([
  ["hybrid", "Native + English Assist (smooth barge-in)"],
  ["en-locked", "English-Locked + Instant Barge-In"],
  ["native", "Native Live only"],
]);

const SHORT_INTERRUPT_COMMANDS = new Set(["stop", "wait", "hold", "yes", "no", "yeah", "nope", "close", "checkout", "bag", "back", "next", "cancel", "pause", "hey", "mira"]);

/** Detects common Windows Bluetooth HFP / Hands-Free narrowband mic labels. */
export function isLowBandwidthBluetoothMic(label) {
  return /hands-free|\bhfp\b|\bag audio\b|\bheadset\b.*bluetooth|bluetooth.*\bheadset\b/i.test(String(label ?? ""));
}

/** Collapses whitespace and trims a recognized utterance. */
export function normalizeSpokenText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function wordsList(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter(Boolean);
}

/**
 * Guards against speaker bleed of Mira's own voice without blocking genuine
 * user interruptions such as "wait", "stop", or "show me the hoodie".
 */
export function isLikelyAvatarEcho(heardText, recentAvatarText) {
  const heardWords = wordsList(heardText);
  const avatarWords = wordsList(recentAvatarText);
  if (!heardWords.length || !avatarWords.length) return false;
  if (heardWords.length === 1 && SHORT_INTERRUPT_COMMANDS.has(heardWords[0])) return false;

  const heardJoined = heardWords.join(" ");
  const avatarJoined = avatarWords.join(" ");
  if (heardWords.length >= 2 && avatarJoined.includes(heardJoined)) return true;

  const avatarSet = new Set(avatarWords);
  let matches = 0;
  for (const w of heardWords) {
    if (avatarSet.has(w)) matches += 1;
  }
  return matches / heardWords.length >= 0.75;
}

/**
 * Decides whether browser English-locked STT should rescue a noisy or
 * misheard native transcript in `hybrid` mode.
 */
export function needsEnglishRescue(nativeText, browserText) {
  const bWords = wordsList(browserText);
  if (bWords.length < 2) return false;
  const rawNative = String(nativeText ?? "").trim();
  if (!rawNative) return true;
  if (/[^\x20-\x7e]/.test(rawNative)) return true;
  const nSet = new Set(wordsList(rawNative));
  if (!nSet.size) return true;
  let overlap = 0;
  for (const w of bWords) {
    if (nSet.has(w)) overlap += 1;
  }
  return overlap / bWords.length < 0.45;
}

const SILENT_DB = -100;
const QUIET_ROOM_DB = -70;
const LOUDEST_ROOM_DB = -36;

/** Frame RMS level in dB below full scale (-100 silence .. 0 full scale). */
export function levelDb(samples) {
  const count = samples?.length ?? 0;
  if (!count) return SILENT_DB;
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / count);
  if (!(rms > 0)) return SILENT_DB;
  return Math.max(SILENT_DB, 20 * Math.log10(rms));
}

/**
 * Echo-guarded acoustic barge-in detector adapted from Workroom's mic gate.
 * Fires `"barge-in"` when the mic stays above threshold continuously for `gateMs`.
 */
export function createBargeInGate({
  gateMs = 120,
  cooldownMs = 700,
  openDb = -42,
  marginDb = 12,
  echoGuardDb = 12,
} = {}) {
  let room = QUIET_ROOM_DB;
  let overSince = null;
  let lastTriggerAt = -Infinity;

  const threshold = (avatarPlaying = false) => Math.max(openDb, room + marginDb) + (avatarPlaying ? echoGuardDb : 0);

  return {
    threshold,
    step({ db, t, avatarPlaying = false, muted = false }) {
      if (muted) {
        overSince = null;
        return null;
      }
      const gateDb = threshold(avatarPlaying);
      if (db >= gateDb) {
        if (overSince === null) overSince = t;
        if (t - overSince >= gateMs && t - lastTriggerAt >= cooldownMs) {
          lastTriggerAt = t;
          overSince = null;
          return "barge-in";
        }
        return null;
      }
      overSince = null;
      if (!avatarPlaying) {
        room = Math.min(LOUDEST_ROOM_DB, Math.max(SILENT_DB, db < room ? db : room + (db - room) * 0.02));
      }
      return null;
    },
  };
}

/** Returns the browser's SpeechRecognition constructor when available. */
export function defaultSpeechRecognitionCtor() {
  if (typeof globalThis === "undefined") return null;
  return globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition ?? null;
}

function shouldEarlyCommit(text) {
  const words = wordsList(text);
  if (words.length >= 2) return true;
  return words.length === 1 && SHORT_INTERRUPT_COMMANDS.has(words[0]);
}

/**
 * Manages `hybrid`, `en-locked`, and `native` speech modes with:
 * - Instant voice barge-in while wearing headphones (STT stays alive while Mira speaks)
 * - Echo-guarded speaker protection (`headphones: false`) with instant `triggerBargeIn()` wakeup
 * - Early-commit stability timer (`earlyCommitMs = 650`) in `en-locked` mode + dedup against late `isFinal`
 */
export function createSpeechController({
  SpeechRecognitionCtor = defaultSpeechRecognitionCtor(),
  initialMode = "hybrid",
  initialLocale = "en-US",
  initialHeadphones = true,
  getRecentAvatarText = () => "",
  onInterim,
  onFinal,
  onBargeIn,
  onStateChange,
  onWarning,
  earlyCommitMs = 650,
  dedupWindowMs = 2500,
  resumeDelayMs = 220,
  restartDelayMs = 250,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const normalizeMode = (candidate) => {
    if (!SpeechRecognitionCtor) return "native";
    return VOICE_MODES.some(([code]) => code === candidate) ? candidate : "hybrid";
  };

  let mode = normalizeMode(initialMode);
  let locale = SPEECH_LOCALES.some(([code]) => code === initialLocale) ? initialLocale : "en-US";
  let headphones = initialHeadphones !== false;
  let running = false;
  let muted = false;
  let avatarSpeaking = false;
  let bargeInActive = false;
  let recognition = null;
  let starting = false;
  let resumeTimer = null;
  let restartTimer = null;
  let earlyCommitTimer = null;
  let pendingInterim = "";
  let lastCommittedNorm = "";
  let lastCommittedAt = -Infinity;
  let lastCommitWasEarly = false;
  let lastBargeInAt = -Infinity;
  let consecutiveErrors = 0;

  const clearEarlyCommit = () => {
    if (earlyCommitTimer !== null) {
      clearTimer(earlyCommitTimer);
      earlyCommitTimer = null;
    }
    pendingInterim = "";
  };

  const clearTimers = () => {
    clearEarlyCommit();
    if (resumeTimer !== null) {
      clearTimer(resumeTimer);
      resumeTimer = null;
    }
    if (restartTimer !== null) {
      clearTimer(restartTimer);
      restartTimer = null;
    }
  };

  const emitState = () => {
    onStateChange?.({
      mode,
      locale,
      headphones,
      running,
      muted,
      pausedForAvatar: avatarSpeaking && !headphones && !bargeInActive,
      supported: Boolean(SpeechRecognitionCtor),
      listening: Boolean(recognition),
    });
  };

  const stopRecognizer = () => {
    clearTimers();
    const rec = recognition;
    recognition = null;
    starting = false;
    if (!rec) return;
    try {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      rec.abort?.();
    } catch {
      // Ignore abort errors from already-ended sessions.
    }
  };

  const usesBrowserStt = () => mode === "hybrid" || mode === "en-locked";
  const canListenWhileAvatarSpeaks = () => headphones || bargeInActive;
  const shouldListen = () => Boolean(SpeechRecognitionCtor && running && usesBrowserStt() && !muted && (!avatarSpeaking || canListenWhileAvatarSpeaks()));

  const commitText = (rawText, { restartForCleanBuffer = false, isEarly = false } = {}) => {
    const clean = normalizeSpokenText(rawText);
    if (!clean) return false;
    const normWords = wordsList(clean);
    const norm = normWords.join(" ");
    if (!norm) return false;
    const ts = now();
    if (norm === lastCommittedNorm && ts - lastCommittedAt < dedupWindowMs) return false;
    // Word-aligned prefix dedup ONLY against a just-committed early interim (never swallows genuine short commands like "no", "back", "show me").
    if (lastCommitWasEarly && lastCommittedNorm && ts - lastCommittedAt < dedupWindowMs) {
      const lastWords = lastCommittedNorm.split(" ");
      const isPrefix = normWords.length >= 2 && normWords.length < lastWords.length && normWords.every((w, i) => w === lastWords[i]);
      if (isPrefix) return false;
    }
    if (avatarSpeaking && isLikelyAvatarEcho(clean, getRecentAvatarText?.())) return false;

    lastCommittedNorm = norm;
    lastCommittedAt = ts;
    lastCommitWasEarly = isEarly;
    clearEarlyCommit();
    onInterim?.("");
    if (avatarSpeaking && mode === "en-locked" && ts - lastBargeInAt >= 600) {
      lastBargeInAt = ts;
      onBargeIn?.(clean);
    }
    onFinal?.(clean);
    if (restartForCleanBuffer && shouldListen()) {
      stopRecognizer();
      startRecognizer();
    }
    return true;
  };

  const scheduleEarlyCommit = (interimText) => {
    if (mode !== "en-locked" || !shouldEarlyCommit(interimText)) {
      if (earlyCommitTimer !== null) {
        clearTimer(earlyCommitTimer);
        earlyCommitTimer = null;
      }
      pendingInterim = interimText;
      return;
    }
    if (interimText === pendingInterim && earlyCommitTimer !== null) return;
    pendingInterim = interimText;
    if (earlyCommitTimer !== null) clearTimer(earlyCommitTimer);
    earlyCommitTimer = setTimer(() => {
      earlyCommitTimer = null;
      const toCommit = pendingInterim;
      pendingInterim = "";
      if (shouldListen() && toCommit) {
        commitText(toCommit, { restartForCleanBuffer: true, isEarly: true });
      }
    }, earlyCommitMs);
  };

  const startRecognizer = () => {
    if (!shouldListen() || recognition || starting) return;
    starting = true;
    let rec;
    try {
      rec = new SpeechRecognitionCtor();
    } catch (error) {
      starting = false;
      onWarning?.(`Browser speech recognition could not start: ${error?.message ?? error}`);
      return;
    }

    rec.lang = locale;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (event) => {
      consecutiveErrors = 0;
      let interim = "";
      const finals = [];
      const startIndex = Number.isInteger(event?.resultIndex) ? event.resultIndex : 0;
      const results = event?.results ?? [];
      for (let i = startIndex; i < results.length; i += 1) {
        const res = results[i];
        const transcript = normalizeSpokenText(res?.[0]?.transcript ?? "");
        if (!transcript) continue;
        if (res.isFinal) finals.push(transcript);
        else interim = interim ? `${interim} ${transcript}` : transcript;
      }

      // Instant barge-in as soon as real multi-word or command user speech appears while Mira is talking.
      const probe = interim || finals[0] || "";
      if (
        mode === "en-locked" &&
        avatarSpeaking &&
        probe &&
        shouldEarlyCommit(probe) &&
        !isLikelyAvatarEcho(probe, getRecentAvatarText?.()) &&
        now() - lastBargeInAt >= 600
      ) {
        lastBargeInAt = now();
        onBargeIn?.(probe);
      }

      for (const text of finals) {
        commitText(text);
      }
      if (interim) {
        const normInterim = wordsList(interim).join(" ");
        const isEcho = avatarSpeaking && isLikelyAvatarEcho(interim, getRecentAvatarText?.());
        const isLateDuplicate = normInterim && normInterim === lastCommittedNorm && now() - lastCommittedAt < dedupWindowMs;
        if (!isEcho && !isLateDuplicate) {
          onInterim?.(interim);
          scheduleEarlyCommit(interim);
        }
      } else if (!finals.length) {
        clearEarlyCommit();
        onInterim?.("");
      }
    };

    rec.onerror = (event) => {
      if (recognition !== rec) return;
      const code = String(event?.error ?? "unknown");
      if (code === "no-speech" || code === "aborted") return;
      if (code === "not-allowed" || code === "service-not-allowed") {
        onWarning?.("Browser speech recognition permission was denied. Switch to Native Live only or allow microphone access.");
        running = false;
        stopRecognizer();
        onInterim?.("");
        emitState();
        return;
      }
      consecutiveErrors += 1;
      if (code === "audio-capture") {
        onWarning?.("No microphone is available for browser speech recognition.");
      } else if (consecutiveErrors >= 3) {
        onWarning?.(`Browser speech recognition hit an error (${code}). You can keep typing or switch to Native Live only.`);
      }
    };

    rec.onend = () => {
      if (recognition !== rec) return;
      recognition = null;
      starting = false;
      emitState();
      if (!shouldListen()) return;
      if (restartTimer !== null) {
        clearTimer(restartTimer);
        restartTimer = null;
      }
      const backoff = Math.min(3500, restartDelayMs * Math.max(1, 2 ** Math.min(3, consecutiveErrors)));
      restartTimer = setTimer(() => {
        restartTimer = null;
        startRecognizer();
      }, backoff);
    };

    recognition = rec;
    try {
      rec.start();
      starting = false;
    } catch {
      recognition = null;
      starting = false;
    }
    emitState();
  };

  return {
    isEnglishLockedSupported: () => Boolean(SpeechRecognitionCtor),
    getMode: () => mode,
    getLocale: () => locale,
    getHeadphones: () => headphones,

    setMode(nextMode) {
      if (nextMode !== "native" && !SpeechRecognitionCtor) {
        onWarning?.("This browser does not support browser speech recognition. Use Chrome or Edge, or stay on Native Live only.");
        emitState();
        return false;
      }
      const resolved = normalizeMode(nextMode);
      if (resolved === mode) return true;
      mode = resolved;
      consecutiveErrors = 0;
      lastCommittedNorm = "";
      stopRecognizer();
      onInterim?.("");
      if (shouldListen()) startRecognizer();
      emitState();
      return true;
    },

    setLocale(nextLocale) {
      const valid = SPEECH_LOCALES.some(([code]) => code === nextLocale) ? nextLocale : "en-US";
      if (valid === locale) return;
      locale = valid;
      if (recognition) {
        stopRecognizer();
        if (shouldListen()) startRecognizer();
      }
      emitState();
    },

    setHeadphones(nextHeadphones) {
      const value = nextHeadphones !== false;
      if (value === headphones) return;
      headphones = value;
      if (headphones) {
        if (resumeTimer !== null) {
          clearTimer(resumeTimer);
          resumeTimer = null;
        }
        bargeInActive = false;
        if (shouldListen() && !recognition) startRecognizer();
      } else if (avatarSpeaking && !bargeInActive) {
        stopRecognizer();
        onInterim?.("");
      }
      emitState();
    },

    setMuted(nextMuted) {
      const value = nextMuted === true;
      if (value === muted) return;
      muted = value;
      if (muted) {
        bargeInActive = false;
        stopRecognizer();
        onInterim?.("");
      } else if (shouldListen()) {
        startRecognizer();
      }
      emitState();
    },

    setAvatarSpeaking(isSpeaking) {
      const speaking = isSpeaking === true;
      if (speaking === avatarSpeaking) return;
      avatarSpeaking = speaking;
      if (resumeTimer !== null) {
        clearTimer(resumeTimer);
        resumeTimer = null;
      }
      if (!speaking) {
        bargeInActive = false;
        if (!headphones && shouldListen() && !recognition) {
          resumeTimer = setTimer(() => {
            resumeTimer = null;
            startRecognizer();
          }, resumeDelayMs);
        }
      } else {
        bargeInActive = false;
        if (!headphones) {
          stopRecognizer();
          onInterim?.("");
        }
      }
      emitState();
    },

    /** Wakes STT immediately when acoustic gate or user interrupts Mira. */
    triggerBargeIn() {
      if (avatarSpeaking) bargeInActive = true;
      if (resumeTimer !== null) {
        clearTimer(resumeTimer);
        resumeTimer = null;
      }
      if (shouldListen() && !recognition) startRecognizer();
      emitState();
    },

    start() {
      running = true;
      consecutiveErrors = 0;
      lastCommittedNorm = "";
      if (shouldListen()) startRecognizer();
      emitState();
    },

    stop() {
      running = false;
      avatarSpeaking = false;
      bargeInActive = false;
      lastCommittedNorm = "";
      stopRecognizer();
      onInterim?.("");
      emitState();
    },
  };
}

/**
 * Lightweight AudioContext RMS level meter for a MediaStreamTrack.
 * Gracefully no-ops when Web Audio is unavailable.
 */
export function createMicMeter({ onLevel, minIntervalMs = 66 } = {}) {
  let ctx = null;
  let source = null;
  let analyser = null;
  let data = null;
  let rafId = null;
  let lastEmit = 0;
  let activeTrack = null;

  const stop = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (activeTrack && typeof activeTrack.removeEventListener === "function") {
      activeTrack.removeEventListener("ended", stop);
    }
    try {
      source?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    source = null;
    analyser = null;
    data = null;
    activeTrack = null;
    if (ctx) {
      void ctx.close?.().catch(() => {});
      ctx = null;
    }
    onLevel?.(0);
  };

  const start = (track) => {
    if (!track || track === activeTrack) return;
    stop();
    const AudioCtx = typeof globalThis !== "undefined" ? (globalThis.AudioContext ?? globalThis.webkitAudioContext) : null;
    if (!AudioCtx || typeof MediaStream !== "function" || typeof requestAnimationFrame !== "function") return;
    if (track.readyState !== "live") return;
    try {
      ctx = new AudioCtx();
      source = ctx.createMediaStreamSource(new MediaStream([track]));
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      data = new Uint8Array(analyser.fftSize);
      activeTrack = track;
      track.addEventListener?.("ended", stop, { once: true });
      if (ctx.state === "suspended") void ctx.resume?.().catch(() => {});

      const tick = (now) => {
        if (!analyser || !data) return;
        if (now - lastEmit >= minIntervalMs) {
          lastEmit = now;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i += 1) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / data.length);
          const scaled = Math.min(1, Math.max(0, rms * 3.8));
          onLevel?.(scaled);
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } catch {
      stop();
    }
  };

  return { start, stop };
}

/**
 * Local echo-guarded acoustic barge-in monitor for `en-locked` mode when the
 * user is on speakers (`headphones: false`). Releases all mic tracks cleanly on `stop()`.
 */
export function createBargeInMonitor({
  onBargeIn,
  onLevel,
  isAvatarSpeaking = () => false,
  isMuted = () => false,
  intervalMs = 25,
} = {}) {
  let ctx = null;
  let stream = null;
  let source = null;
  let analyser = null;
  let samples = null;
  let timer = null;
  let running = false;
  let generation = 0;

  const stop = () => {
    generation += 1;
    running = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    try {
      source?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    source = null;
    analyser = null;
    samples = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    if (ctx) {
      void ctx.close?.().catch(() => {});
      ctx = null;
    }
    onLevel?.(0);
  };

  const start = async (deviceId = "") => {
    stop();
    const AudioCtx = typeof globalThis !== "undefined" ? (globalThis.AudioContext ?? globalThis.webkitAudioContext) : null;
    const getUserMedia = globalThis.navigator?.mediaDevices?.getUserMedia?.bind(globalThis.navigator.mediaDevices);
    if (!AudioCtx || !getUserMedia) return false;
    const myGen = generation;
    running = true;
    try {
      const audio = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(deviceId && deviceId !== "default" ? { deviceId: { ideal: deviceId } } : {}),
      };
      const opened = await getUserMedia({ audio });
      if (!running || myGen !== generation) {
        for (const track of opened.getTracks()) track.stop();
        return false;
      }
      stream = opened;
      ctx = new AudioCtx();
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      samples = new Float32Array(analyser.fftSize);
      if (ctx.state === "suspended") void ctx.resume?.().catch(() => {});
      const gate = createBargeInGate();

      timer = setInterval(() => {
        if (!analyser || !samples || !running) return;
        analyser.getFloatTimeDomainData(samples);
        const db = levelDb(samples);
        const norm = Math.min(1, Math.max(0, (db + 60) / 48));
        onLevel?.(isMuted() ? 0 : norm);
        const fired = gate.step({
          db,
          t: performance.now(),
          avatarPlaying: isAvatarSpeaking(),
          muted: isMuted(),
        });
        if (fired === "barge-in" && isAvatarSpeaking()) {
          onBargeIn?.();
        }
      }, intervalMs);
      return true;
    } catch {
      stop();
      return false;
    }
  };

  return { start, stop };
}
