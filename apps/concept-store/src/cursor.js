/**
 * Real-time spatial cursor tracking and directional click guidance for
 * The Concept Store.
 *
 * Pure helpers (`regionLabel`, `screenRegion`, `directionToRect`,
 * `describeCursorTarget`, `createCursorController`) hold no DOM so they run
 * directly in Node unit tests. `attachCursorTracking` binds continuous
 * pointer, hover, focus, photo-pin, gap-grace, and active guide beacons to the
 * live storefront DOM.
 */
import { describe, plain } from "./catalog.js";

/** Maps normalized [0..1, 0..1] photo coordinates into a plain English garment region. */
export function regionLabel(xNorm, yNorm) {
  const x = Math.min(1, Math.max(0, Number.isFinite(xNorm) ? xNorm : 0.5));
  const y = Math.min(1, Math.max(0, Number.isFinite(yNorm) ? yNorm : 0.5));
  const v = y < 0.25 ? "top" : y < 0.45 ? "upper" : y > 0.78 ? "bottom" : y > 0.58 ? "lower" : "middle";
  const h = x < 0.34 ? "left" : x > 0.66 ? "right" : "center";
  if (v === "middle" && h === "center") return "center";
  return `${v}-${h}`;
}

/** Maps normalized viewport [0..1, 0..1] coordinates into a plain English screen zone. */
export function screenRegion(xNorm, yNorm) {
  const x = Math.min(1, Math.max(0, Number.isFinite(xNorm) ? xNorm : 0.5));
  const y = Math.min(1, Math.max(0, Number.isFinite(yNorm) ? yNorm : 0.5));
  const v = y < 0.24 ? "top" : y > 0.76 ? "bottom" : "middle";
  const h = x < 0.3 ? "left" : x > 0.7 ? "right" : "center";
  if (v === "middle" && h === "center") return "center";
  if ((v === "top" || v === "bottom") && (h === "left" || h === "right")) return `${v}-${h} corner`;
  return `${v}-${h}`;
}

/**
 * Computes step-by-step plain-English direction from pointer `point` to a
 * target element bounding box `rect` inside `viewport`.
 */
export function directionToRect(point, rect, viewport, { wasArrived = false } = {}) {
  const vw = Math.max(1, Number(viewport?.width) || 1280);
  const vh = Math.max(1, Number(viewport?.height) || 800);
  const left = Number(rect?.left) || 0;
  const top = Number(rect?.top) || 0;
  const width = Math.max(0, Number(rect?.width) || 0);
  const height = Math.max(0, Number(rect?.height) || 0);
  const cx = left + width / 2;
  const cy = top + height / 2;
  const zone = screenRegion(cx / vw, cy / vh);

  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return {
      arrived: false,
      distance: null,
      dx: null,
      dy: null,
      zone,
      move: `toward the ${zone}`,
      text: `look in the ${zone}`,
    };
  }

  const pad = wasArrived ? 16 : 6;
  const inside =
    point.x >= left - pad &&
    point.x <= left + width + pad &&
    point.y >= top - pad &&
    point.y <= top + height + pad;

  if (inside) {
    return { arrived: true, distance: 0, dx: 0, dy: 0, zone, move: "", text: "right on it, ready to click" };
  }

  const dx = cx - point.x;
  const dy = cy - point.y;
  const distance = Math.round(Math.hypot(dx, dy));
  const deadband = 28;
  let h = "";
  let v = "";
  if (Math.abs(dx) > deadband) {
    const dir = dx > 0 ? "right" : "left";
    h = Math.abs(dx) > vw * 0.32 ? `far ${dir}` : Math.abs(dx) < vw * 0.1 ? `slightly ${dir}` : dir;
  }
  if (Math.abs(dy) > deadband) {
    const dir = dy > 0 ? "down" : "up";
    v = Math.abs(dy) > vh * 0.32 ? `far ${dir}` : Math.abs(dy) < vh * 0.1 ? `slightly ${dir}` : dir;
  }
  const move = [h, v].filter(Boolean).join(" and ") || "slightly closer";
  return {
    arrived: false,
    distance,
    dx: Math.round(dx),
    dy: Math.round(dy),
    zone,
    move,
    text: `move ${move} toward the ${zone}`,
  };
}

function appendHints(base, hints) {
  if (!Array.isArray(hints) || !hints.length) return base;
  const clean = hints.map((h) => plain(h, 90)).filter(Boolean).slice(0, 3);
  return clean.length ? `${base} Nearby: ${clean.join("; ")}.` : base;
}

/**
 * Turns a structured cursor target into `{ key, kind, summary, pieceId, note }`.
 * Every `note` is prefixed with `[cursor] `, pure ASCII, and bounded <= 420 chars.
 */
export function describeCursorTarget(target) {
  if (!target || typeof target !== "object") return null;
  const kind = String(target.kind ?? "");
  const id = typeof target.pieceId === "string" ? plain(target.pieceId, 24) : "";
  const label = typeof target.label === "string" ? plain(target.label, 120) : "";
  const region = typeof target.screenRegion === "string" && target.screenRegion.trim() ? plain(target.screenRegion, 32) : "";
  const posClause = region ? ` (cursor at ${region} of screen)` : "";
  const hints = Array.isArray(target.hints) ? target.hints : [];

  if (kind === "piece") {
    if (!id || !label) return null;
    const place = plain(target.place || "the floor", 40);
    return {
      key: `piece:${place}:${id}`,
      kind,
      summary: `${label} (${place})`,
      pieceId: id,
      note: plain(
        appendHints(
          `[cursor] Over ${label} (id ${id}; never say the id aloud) on ${place}${posClause}. If they say this, that, or it, they mean this piece.`,
          hints,
        ),
        420,
      ),
    };
  }

  if (kind === "bag-item") {
    if (!id || !label) return null;
    return {
      key: `bag-item:${id}`,
      kind,
      summary: `${label} (in bag)`,
      pieceId: id,
      note: plain(
        appendHints(
          `[cursor] Over ${label} (id ${id}; never say the id aloud) in their bag${posClause}.`,
          hints,
        ),
        420,
      ),
    };
  }

  if (kind === "open-piece") {
    if (!id || !label) return null;
    const part = plain(target.part || "details", 32);
    return {
      key: `open-piece:${id}:${part}`,
      kind,
      summary: `${label} (${part})`,
      pieceId: id,
      note: plain(
        appendHints(
          `[cursor] Over the open piece ${part} for ${label} (id ${id}; never say the id aloud)${posClause}.`,
          hints,
        ),
        420,
      ),
    };
  }

  if (kind === "photo-hover") {
    if (!id || !label) return null;
    const photoIndex = Number.isInteger(target.photoIndex) && target.photoIndex >= 0 ? target.photoIndex : 0;
    const spot = plain(target.region || regionLabel(target.x, target.y), 32);
    return {
      key: `photo-hover:${id}:${photoIndex}:${spot}`,
      kind,
      summary: `${spot} of photo for ${label}`,
      pieceId: id,
      note: plain(
        appendHints(
          `[cursor] Hovering over the ${spot} area of photo ${photoIndex + 1} for ${label} (id ${id}; never say the id aloud)${posClause}.`,
          hints,
        ),
        420,
      ),
    };
  }

  if (kind === "photo-spot") {
    if (!id || !label) return null;
    const photoIndex = Number.isInteger(target.photoIndex) && target.photoIndex >= 0 ? target.photoIndex : 0;
    const spot = plain(target.region || regionLabel(target.x, target.y), 32);
    return {
      key: `photo-spot:${id}:${photoIndex}:${spot}`,
      kind,
      summary: `Pinned ${spot} of photo for ${label}`,
      pieceId: id,
      note: plain(
        appendHints(
          `[cursor] Pinned the ${spot} area of photo ${photoIndex + 1} for ${label} (id ${id}; never say the id aloud)${posClause}. If they ask about here or this detail, they mean that area.`,
          hints,
        ),
        420,
      ),
    };
  }

  if (kind === "size") {
    const size = plain(target.size, 24);
    if (!size) return null;
    const about = id && label ? ` for ${label} (id ${id}; never say the id aloud)` : label ? ` for ${label}` : "";
    return {
      key: `size:${id || "none"}:${size}`,
      kind,
      summary: `size ${size}${label ? ` on ${label}` : ""}`,
      pieceId: id || null,
      note: plain(appendHints(`[cursor] Over size ${size}${about}${posClause}.`, hints), 420),
    };
  }

  if (kind === "action") {
    if (!label) return null;
    const about = id && target.pieceLabel ? ` for ${plain(target.pieceLabel, 100)} (id ${id}; never say the id aloud)` : "";
    return {
      key: `action:${id || "none"}:${label}`,
      kind,
      summary: `${label} button${region ? ` (${region})` : ""}`,
      pieceId: id || null,
      note: plain(appendHints(`[cursor] Over the ${label} button${about}${posClause}.`, hints), 420),
    };
  }

  if (kind === "filter") {
    if (!label) return null;
    const group = plain(target.group || "store", 24);
    return {
      key: `filter:${group}:${label}`,
      kind,
      summary: `${label} ${group} filter`,
      pieceId: null,
      note: plain(appendHints(`[cursor] Over the ${label} ${group} filter${posClause}.`, hints), 420),
    };
  }

  if (kind === "space") {
    const zone = region || screenRegion(target.xNorm, target.yNorm);
    const pct =
      Number.isFinite(target.xNorm) && Number.isFinite(target.yNorm)
        ? ` (${Math.round(target.xNorm * 100)}% across, ${Math.round(target.yNorm * 100)}% down)`
        : "";
    return {
      key: `space:${zone}`,
      kind,
      summary: `empty space (${zone})`,
      pieceId: null,
      note: plain(appendHints(`[cursor] Over empty space at ${zone} of screen${pct}.`, hints), 420),
    };
  }

  return null;
}

/**
 * Dwell-debounced, rate-limited spatial cursor controller with connection
 * gating, speech-onset flush, photo-spot pinning, and directional click guidance.
 */
export function createCursorController({
  onNote,
  onGuideArrival,
  onChange,
  isConnected = () => true,
  dwellMs = 380,
  minGapMs = 1100,
  pinGapMs = 350,
  guideGapMs = 1000,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let enabled = true;
  /** @type {ReturnType<typeof describeCursorTarget>} */
  let current = null;
  /** @type {{pieceId: string, pieceLabel: string, photoIndex: number, x: number, y: number, region: string, at: number} | null} */
  let photoPin = null;
  /** @type {{x: number, y: number, xNorm: number, yNorm: number, region: string} | null} */
  let pointer = null;
  /** @type {string[]} */
  let hints = [];
  /** @type {{key: string, label: string, zone: string, lastMove: string, lastText: string, arrived: boolean, lastSentAt: number} | null} */
  let guide = null;

  let lastSentKey = "";
  let lastSentAt = -Infinity;
  let lastPinSentAt = -Infinity;
  let lastArrivalAt = -Infinity;
  let pendingTimer = null;

  const cancelTimer = () => {
    if (pendingTimer !== null) {
      clearTimer(pendingTimer);
      pendingTimer = null;
    }
  };

  const emitChange = () => {
    onChange?.(snapshot());
  };

  const sendCurrent = ({ force = false } = {}) => {
    if (!enabled || !current || !isConnected()) return false;
    if (!force && current.key === lastSentKey) return false;
    const note = current.note;
    lastSentKey = current.key;
    lastSentAt = now();
    onNote?.(note);
    return true;
  };

  const scheduleSend = (delayMs) => {
    cancelTimer();
    pendingTimer = setTimer(() => {
      pendingTimer = null;
      if (!enabled || !current || !isConnected()) return;
      if (current.key === lastSentKey) return;
      const wait = minGapMs - (now() - lastSentAt);
      if (wait > 0) {
        scheduleSend(wait);
        return;
      }
      sendCurrent();
    }, Math.max(0, delayMs));
  };

  const snapshot = () => ({
    enabled,
    target: current ? { ...current } : null,
    photoPin: photoPin ? { ...photoPin } : null,
    pointer: pointer ? { ...pointer } : null,
    hints: [...hints],
    guide: guide ? { ...guide } : null,
  });

  return {
    setEnabled(next) {
      const value = next === true;
      if (value === enabled) return;
      enabled = value;
      cancelTimer();
      if (!enabled) {
        current = null;
        photoPin = null;
        hints = [];
        guide = null;
        lastSentKey = "";
      }
      emitChange();
    },

    setPointer(info) {
      if (!info || !Number.isFinite(info.x) || !Number.isFinite(info.y)) return;
      const xNorm = Math.min(1, Math.max(0, Number.isFinite(info.xNorm) ? info.xNorm : 0.5));
      const yNorm = Math.min(1, Math.max(0, Number.isFinite(info.yNorm) ? info.yNorm : 0.5));
      pointer = { x: Math.round(info.x), y: Math.round(info.y), xNorm, yNorm, region: screenRegion(xNorm, yNorm) };
      if (Array.isArray(info.hints)) hints = info.hints.slice(0, 3);
    },

    point(rawTarget) {
      if (!enabled) return;
      const described = rawTarget ? describeCursorTarget(rawTarget) : null;
      if (Array.isArray(rawTarget?.hints)) hints = rawTarget.hints.slice(0, 3);
      const nextKey = described?.key ?? "";
      const prevKey = current?.key ?? "";
      if (nextKey === prevKey) return;
      current = described;
      cancelTimer();
      if (!described) {
        lastSentKey = "";
      } else if (described.key !== lastSentKey) {
        const elapsed = now() - lastSentAt;
        const delay = Math.max(dwellMs, elapsed < minGapMs ? minGapMs - elapsed : 0);
        scheduleSend(delay);
      }
      emitChange();
    },

    pinPhoto({ pieceId, pieceLabel, photoIndex = 0, x, y }) {
      if (!enabled) return null;
      const clampedX = Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0.5));
      const clampedY = Math.min(1, Math.max(0, Number.isFinite(y) ? y : 0.5));
      const index = Number.isInteger(photoIndex) && photoIndex >= 0 ? photoIndex : 0;
      const region = regionLabel(clampedX, clampedY);
      const id = plain(pieceId, 24);
      const label = plain(pieceLabel, 120);
      if (!id || !label) return null;

      photoPin = { pieceId: id, pieceLabel: label, photoIndex: index, x: clampedX, y: clampedY, region, at: now() };
      const described = describeCursorTarget({
        kind: "photo-spot",
        pieceId: id,
        label,
        photoIndex: index,
        x: clampedX,
        y: clampedY,
        region,
        screenRegion: pointer?.region ?? "",
        hints,
      });
      if (described) {
        current = described;
        cancelTimer();
        if (isConnected() && described.key !== lastSentKey && now() - lastPinSentAt >= pinGapMs) {
          lastPinSentAt = now();
          lastSentKey = described.key;
          lastSentAt = now();
          onNote?.(described.note);
        }
      }
      emitChange();
      return { ...photoPin };
    },

    clearPhotoPin() {
      if (!photoPin) return;
      photoPin = null;
      if (current?.key?.startsWith("photo-spot:")) current = null;
      emitChange();
    },

    setGuide({ key, label, direction }) {
      if (!key || !label) {
        if (guide) {
          guide = null;
          emitChange();
        }
        return null;
      }
      guide = {
        key: String(key),
        label: plain(label, 80),
        zone: plain(direction?.zone ?? "", 32),
        lastMove: plain(direction?.move ?? "", 64),
        lastText: plain(direction?.text ?? "", 120),
        arrived: direction?.arrived === true,
        lastSentAt: now(),
      };
      emitChange();
      return { ...guide };
    },

    clearGuide() {
      if (!guide) return;
      guide = null;
      emitChange();
    },

    updateGuideProgress(direction) {
      if (!guide || !direction || !enabled) return false;
      const wasArrived = guide.arrived;
      const nowArrived = direction.arrived === true;
      guide.zone = plain(direction.zone ?? guide.zone, 32);
      guide.lastText = plain(direction.text ?? guide.lastText, 120);

      if (nowArrived && !wasArrived) {
        guide.arrived = true;
        guide.lastMove = "";
        const canNotify = isConnected() && now() - lastArrivalAt >= guideGapMs;
        guide.lastSentAt = now();
        emitChange();
        if (canNotify) {
          lastArrivalAt = now();
          const note = plain(
            `[cursor] The customer's cursor just landed right on the ${guide.label}. Tell them briefly to click now.`,
            300,
          );
          onGuideArrival?.(note);
          return true;
        }
        return false;
      }

      if (!nowArrived) {
        const nextMove = plain(direction.move ?? "", 64);
        const changed = nextMove !== guide.lastMove || wasArrived;
        guide.arrived = false;
        if (changed && now() - guide.lastSentAt >= guideGapMs) {
          guide.lastMove = nextMove;
          guide.lastSentAt = now();
          const where = pointer?.region ? `at ${pointer.region} of screen` : "moving";
          const note = plain(
            `[cursor] Guiding to ${guide.label}: cursor is ${where}; ${direction.text}.`,
            320,
          );
          emitChange();
          if (isConnected()) {
            onNote?.(note);
            return true;
          }
          return false;
        }
      }
      emitChange();
      return false;
    },

    /** Immediately sends the current target note if connected (`force` resends same key). */
    flushNow({ force = false } = {}) {
      cancelTimer();
      return sendCurrent({ force });
    },

    snapshot,

    reset() {
      cancelTimer();
      current = null;
      photoPin = null;
      hints = [];
      guide = null;
      lastSentKey = "";
      lastSentAt = -Infinity;
      lastPinSentAt = -Infinity;
      lastArrivalAt = -Infinity;
      emitChange();
    },
  };
}

/**
 * Binds continuous spatial cursor tracking, gap-flicker protection, photo-spot
 * pinning, stationary re-sampling, and active guide spotlighting to the DOM.
 */
export function attachCursorTracking({ root = document, floor, controller }) {
  let trackedEl = null;
  let pinRingEl = null;
  let pinFadeTimer = null;
  let guideEl = null;
  let guideKey = "";
  let gapTimer = null;
  let lastMoveEmit = 0;
  let lastPointer = { x: 0, y: 0, valid: false };

  const viewport = () => ({
    width: Math.max(1, globalThis.innerWidth || root.documentElement?.clientWidth || 1280),
    height: Math.max(1, globalThis.innerHeight || root.documentElement?.clientHeight || 800),
  });

  const isVisible = (el) => {
    if (!(el instanceof Element) || el.closest("[hidden]")) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const clearGapTimer = () => {
    if (gapTimer !== null) {
      clearTimeout(gapTimer);
      gapTimer = null;
    }
  };

  const clearHighlight = () => {
    if (trackedEl) {
      trackedEl.classList.remove("cursor-tracked");
      trackedEl = null;
    }
  };

  const setHighlight = (el) => {
    if (trackedEl === el) return;
    clearHighlight();
    if (el && controller.snapshot().enabled) {
      el.classList.add("cursor-tracked");
      trackedEl = el;
    }
  };

  const clearPinRing = () => {
    if (pinFadeTimer !== null) {
      clearTimeout(pinFadeTimer);
      pinFadeTimer = null;
    }
    if (pinRingEl) {
      pinRingEl.remove();
      pinRingEl = null;
    }
  };

  const clearGuideHighlight = () => {
    if (guideEl) {
      guideEl.classList.remove("guide-target");
      guideEl = null;
    }
    guideKey = "";
  };

  const collectVisibleHints = (x, y) => {
    const vp = viewport();
    const pt = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    const candidates = [];
    const pieceSheet = root.getElementById?.("piece");
    const bagSheet = root.getElementById?.("bag");
    if (pieceSheet && !pieceSheet.hidden) {
      candidates.push(["#piece-close", "Close button"], ["#piece-bag", "Add to bag"], ["#piece-ask", "Ask Mira button"]);
    } else if (bagSheet && !bagSheet.hidden) {
      candidates.push(["#bag-close", "Close button"], ["#carts a", "Checkout button"]);
    } else {
      candidates.push(["#bag-open", "Bag button"], ["#cursor-toggle", "Cursor sight"], ["#more", "Show more"]);
    }
    const out = [];
    for (const [sel, label] of candidates) {
      const el = root.querySelector?.(sel);
      if (!isVisible(el)) continue;
      const dir = directionToRect(pt, el.getBoundingClientRect(), vp);
      out.push(`${label} is in ${dir.zone}${dir.arrived ? " (under cursor)" : dir.move ? ` (${dir.move})` : ""}`);
      if (out.length >= 3) break;
    }
    return out;
  };

  const ACTION_MAP = [
    ["#piece-close", "Close button"],
    ["#bag-close", "Close button"],
    ["#piece-bag", "Add to bag"],
    ["#piece-ask", "Ask Mira about this"],
    ["#piece-link", "See it at the brand's store"],
    ["#bag-open", "Bag"],
    ["#home", "The Concept Store logo"],
    ["#more", "Show more"],
    ["#door-enter", "Come in talk to Mira"],
    ["#door-browse", "Just browse"],
    ["#cursor-toggle", "Cursor sight"],
    ["#toggle", "Call"],
  ];

  const resolve = (eventTarget, x, y) => {
    const vp = viewport();
    const xNorm = Math.min(1, Math.max(0, x / vp.width));
    const yNorm = Math.min(1, Math.max(0, y / vp.height));
    const zone = screenRegion(xNorm, yNorm);
    const hints = collectVisibleHints(x, y);

    if (!(eventTarget instanceof Element)) {
      return { target: { kind: "space", xNorm, yNorm, screenRegion: zone, hints }, highlight: null, isGap: false };
    }
    const currentFloor = floor?.();
    if (!currentFloor) {
      return { target: { kind: "space", xNorm, yNorm, screenRegion: zone, hints }, highlight: null, isGap: false };
    }

    const pieceEl = eventTarget.closest("[data-piece]");
    if (pieceEl) {
      const pieceId = pieceEl.getAttribute("data-piece") || "";
      const piece = currentFloor.piece(pieceId);
      if (piece) {
        if (pieceEl.closest("#bag-items")) {
          return {
            target: { kind: "bag-item", pieceId: piece.id, label: describe(piece), screenRegion: zone, hints },
            highlight: pieceEl,
            isGap: false,
          };
        }
        const place = pieceEl.closest("#picks-items") ? "Mira's picks" : "the floor";
        return {
          target: { kind: "piece", pieceId: piece.id, label: describe(piece), place, screenRegion: zone, hints },
          highlight: pieceEl,
          isGap: false,
        };
      }
    }

    const open = currentFloor.view().open;
    const img = eventTarget.closest("#piece-gallery img");
    if (img && open?.piece) {
      const gallery = img.closest("#piece-gallery");
      const photoIndex = gallery ? Math.max(0, [...gallery.querySelectorAll("img")].indexOf(img)) : 0;
      const rect = img.getBoundingClientRect();
      const ix = rect.width ? (x - rect.left) / rect.width : 0.5;
      const iy = rect.height ? (y - rect.top) / rect.height : 0.5;
      return {
        target: {
          kind: "photo-hover",
          pieceId: open.piece.id,
          label: describe(open.piece),
          photoIndex,
          x: ix,
          y: iy,
          region: regionLabel(ix, iy),
          screenRegion: zone,
          hints,
        },
        highlight: null,
        isGap: false,
      };
    }

    const sizeBtn = eventTarget.closest("#piece-sizes .chip");
    if (sizeBtn) {
      return {
        target: {
          kind: "size",
          pieceId: open?.piece?.id ?? "",
          label: open?.piece ? describe(open.piece) : "",
          size: sizeBtn.textContent?.trim() ?? "",
          screenRegion: zone,
          hints,
        },
        highlight: null,
        isGap: false,
      };
    }

    for (const [selector, defaultLabel] of ACTION_MAP) {
      const match = eventTarget.closest(selector);
      if (!match) continue;
      const isPieceAction = selector === "#piece-bag" || selector === "#piece-ask" || selector === "#piece-link" || selector === "#piece-close";
      const label = selector === "#toggle" ? match.textContent?.trim() || defaultLabel : defaultLabel;
      return {
        target: {
          kind: "action",
          pieceId: isPieceAction ? (open?.piece?.id ?? "") : "",
          pieceLabel: isPieceAction && open?.piece ? describe(open.piece) : "",
          label,
          screenRegion: zone,
          hints,
        },
        highlight: null,
        isGap: false,
      };
    }

    const cartBtn = eventTarget.closest("#carts a");
    if (cartBtn) {
      return {
        target: { kind: "action", label: cartBtn.textContent?.trim() || "Checkout", screenRegion: zone, hints },
        highlight: null,
        isGap: false,
      };
    }

    const navBtn = eventTarget.closest("#brands .nav, #departments .nav, #audiences .chip");
    if (navBtn) {
      const group = navBtn.closest("#brands") ? "brand" : navBtn.closest("#departments") ? "department" : "audience";
      return {
        target: { kind: "filter", group, label: navBtn.textContent?.trim() ?? "", screenRegion: zone, hints },
        highlight: null,
        isGap: false,
      };
    }

    if (open?.piece) {
      const partMap = [
        ["#piece-title", "title"],
        ["#piece-meta", "price and color"],
        ["#piece-description", "description"],
        ["#piece-brand", "brand"],
      ];
      for (const [sel, part] of partMap) {
        if (eventTarget.closest(sel)) {
          return {
            target: { kind: "open-piece", pieceId: open.piece.id, label: describe(open.piece), part, screenRegion: zone, hints },
            highlight: null,
            isGap: false,
          };
        }
      }
    }

    const isGap = Boolean(eventTarget.closest("ul.cards") && !eventTarget.closest("[data-piece]"));
    return {
      target: { kind: "space", xNorm, yNorm, screenRegion: zone, hints },
      highlight: null,
      isGap,
    };
  };

  const applySample = (eventTarget, x, y, { immediate = false } = {}) => {
    if (!controller.snapshot().enabled) {
      clearHighlight();
      return;
    }
    const vp = viewport();
    const xNorm = Math.min(1, Math.max(0, x / vp.width));
    const yNorm = Math.min(1, Math.max(0, y / vp.height));
    const { target, highlight, isGap } = resolve(eventTarget, x, y);
    controller.setPointer({ x, y, xNorm, yNorm, hints: target.hints });

    if (guideEl) {
      if (!isVisible(guideEl)) {
        clearGuideHighlight();
        controller.clearGuide();
      } else {
        const dir = directionToRect({ x, y }, guideEl.getBoundingClientRect(), vp, {
          wasArrived: controller.snapshot().guide?.arrived === true,
        });
        controller.updateGuideProgress(dir);
      }
    }

    if (isGap && trackedEl && !immediate) {
      if (gapTimer === null) {
        gapTimer = setTimeout(() => {
          gapTimer = null;
          setHighlight(null);
          controller.point(target);
        }, 240);
      }
      return;
    }
    clearGapTimer();
    setHighlight(highlight);
    controller.point(target);
  };

  const onPointerMove = (event) => {
    lastPointer = { x: event.clientX, y: event.clientY, valid: true };
    const nowMs = Date.now();
    const targetEl = event.target instanceof Element ? event.target : null;
    const hoveredCard = targetEl?.closest("[data-piece]") ?? null;
    if (hoveredCard === trackedEl && nowMs - lastMoveEmit < 120) return;
    if (!hoveredCard && nowMs - lastMoveEmit < 120) return;
    lastMoveEmit = nowMs;
    applySample(event.target, event.clientX, event.clientY);
  };

  const onPointerOver = (event) => {
    lastPointer = { x: event.clientX, y: event.clientY, valid: true };
    const targetEl = event.target instanceof Element ? event.target : null;
    const hoveredCard = targetEl?.closest("[data-piece]") ?? null;
    const nowMs = Date.now();
    if (!hoveredCard && nowMs - lastMoveEmit < 60) return;
    lastMoveEmit = nowMs;
    applySample(event.target, event.clientX, event.clientY);
  };

  const onFocus = (event) => {
    if (!(event.target instanceof Element)) return;
    const rect = event.target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    lastPointer = { x: cx, y: cy, valid: true };
    applySample(event.target, cx, cy, { immediate: true });
  };

  const onLeaveWindow = () => {
    clearGapTimer();
    clearHighlight();
    controller.point(null);
  };

  const onClick = (event) => {
    if (!(event.target instanceof Element)) return;
    if (guideEl && (event.target === guideEl || guideEl.contains(event.target))) {
      clearGuideHighlight();
      controller.clearGuide();
    }
    if (!controller.snapshot().enabled) return;
    const img = event.target.closest("#piece-gallery img");
    if (!img) return;
    const currentFloor = floor?.();
    const open = currentFloor?.view?.()?.open;
    if (!open?.piece) return;

    const gallery = img.closest("#piece-gallery");
    if (!gallery) return;
    const photoIndex = Math.max(0, [...gallery.querySelectorAll("img")].indexOf(img));
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    const pin = controller.pinPhoto({ pieceId: open.piece.id, pieceLabel: describe(open.piece), photoIndex, x, y });
    if (!pin) return;

    const gRect = gallery.getBoundingClientRect();
    clearPinRing();
    const ring = gallery.ownerDocument.createElement("span");
    ring.className = "photo-pin-ring";
    ring.setAttribute("aria-hidden", "true");
    ring.style.left = `${event.clientX - gRect.left}px`;
    ring.style.top = `${event.clientY - gRect.top}px`;
    gallery.append(ring);
    pinRingEl = ring;
    pinFadeTimer = setTimeout(() => {
      if (pinRingEl === ring) ring.classList.add("settled");
      pinFadeTimer = null;
    }, 900);
  };

  const resample = () => {
    if (!controller.snapshot().enabled || !lastPointer.valid) return;
    const el = root.elementFromPoint?.(lastPointer.x, lastPointer.y) ?? null;
    applySample(el, lastPointer.x, lastPointer.y, { immediate: true });
  };

  const highlightGuide = (el, key, label) => {
    clearGuideHighlight();
    if (!el || !isVisible(el)) {
      controller.clearGuide();
      return null;
    }
    el.classList.add("guide-target");
    guideEl = el;
    guideKey = key;
    const vp = viewport();
    const pt = lastPointer.valid ? { x: lastPointer.x, y: lastPointer.y } : null;
    const dir = directionToRect(pt, el.getBoundingClientRect(), vp);
    controller.setGuide({ key: guideKey, label, direction: dir });
    return dir;
  };

  const leaveTarget = root.documentElement ?? root;
  root.addEventListener("pointermove", onPointerMove, true);
  root.addEventListener("pointerover", onPointerOver, true);
  root.addEventListener("focusin", onFocus, true);
  root.addEventListener("click", onClick, true);
  leaveTarget.addEventListener("mouseleave", onLeaveWindow);

  const unsubscribe = () => {
    clearGapTimer();
    clearHighlight();
    clearPinRing();
    clearGuideHighlight();
    root.removeEventListener("pointermove", onPointerMove, true);
    root.removeEventListener("pointerover", onPointerOver, true);
    root.removeEventListener("focusin", onFocus, true);
    root.removeEventListener("click", onClick, true);
    leaveTarget.removeEventListener("mouseleave", onLeaveWindow);
  };

  unsubscribe.clearHighlight = clearHighlight;
  unsubscribe.clearPinRing = clearPinRing;
  unsubscribe.clearGuideHighlight = clearGuideHighlight;
  unsubscribe.highlightGuide = highlightGuide;
  unsubscribe.resample = resample;
  unsubscribe.getPointer = () => ({ ...lastPointer });
  return unsubscribe;
}
