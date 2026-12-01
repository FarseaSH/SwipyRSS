import { useEffect, useRef, type MouseEvent, type PointerEvent, type RefObject } from "react";
import type { ArticleDirection } from "./useReaderArticleNavigation";

const AXIS_SLOP = 10;
const TOUCH_DISTANCE = 64;
const FLICK_DISTANCE = 30;
const FLICK_VELOCITY = 0.65;
const TOUCH_EDGE_RESERVE = 18;
const WHEEL_DISTANCE = 28;
const WHEEL_PREVIEW_DISTANCE = 132;
const WHEEL_MIN_DELTA = 4;
const WHEEL_IDLE_MS = 110;
const WHEEL_FULL_PREVIEW_IDLE_MS = 48;
const MAX_PREVIEW_PROGRESS = 0.95;

type Options = {
  toolbarRef: RefObject<HTMLDivElement | null>;
  panelRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  horizontal: boolean;
  resetKey: number;
  settling: RefObject<boolean>;
  preview: (direction: ArticleDirection, progress: number) => void;
  rebound: () => void;
  cancelPreview: () => void;
  navigate: (direction: ArticleDirection) => void;
};

type Drag = {
  id: number;
  origin: number;
  crossOrigin: number;
  last: number;
  lastTime: number;
  velocity: number;
  direction?: ArticleDirection;
  travel: number;
};

type WheelBurst = { at: number; direction: ArticleDirection; distance: number; consumed: boolean };

function dominant(movement: number, cross: number) {
  return Math.abs(movement) > Math.abs(cross) * 1.15;
}

function previewProgress(distance: number, travel: number) {
  return MAX_PREVIEW_PROGRESS * Math.max(0, Math.min(1, distance / travel));
}

/** Recognize turns from the expanded capsule while leaving its ordinary button clicks intact. */
export function useReaderToolbarSwipe(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const drag = useRef<Drag | null>(null);
  const suppressClickUntil = useRef(0);
  const wheel = useRef<WheelBurst | null>(null);
  const wheelTimer = useRef(0);

  useEffect(() => {
    const toolbar = options.toolbarRef.current;
    const panel = options.panelRef.current;
    if (!toolbar || !panel) return;

    const wheelAxes = (event: WheelEvent) => latest.current.horizontal
      ? [event.deltaX, event.deltaY] : [event.deltaY, event.deltaX];
    const finishWheel = (burst: WheelBurst) => {
      if (wheel.current !== burst || burst.consumed) return;
      burst.consumed = true;
      const current = latest.current;
      if (current.enabled && !drag.current && burst.distance >= WHEEL_DISTANCE) current.navigate(burst.direction);
      else current.rebound();
    };

    const settleAfterQuiet = (burst: WheelBurst) => {
      window.clearTimeout(wheelTimer.current);
      const delay = burst.distance >= WHEEL_PREVIEW_DISTANCE ? WHEEL_FULL_PREVIEW_IDLE_MS : WHEEL_IDLE_MS;
      wheelTimer.current = window.setTimeout(() => finishWheel(burst), delay);
    };

    // A wheel burst that started on the capsule belongs to it even if the cursor leaves.
    const blockResidualWheel = (event: WheelEvent) => {
      const burst = wheel.current;
      if (!burst || event.ctrlKey || event.deltaMode !== 0 || toolbar.contains(event.target as Node)
        || performance.now() - burst.at > WHEEL_IDLE_MS) return;
      const [movement, cross] = wheelAxes(event);
      if (!dominant(movement, cross)) return;
      event.preventDefault();
      event.stopPropagation();
      burst.at = performance.now();
    };

    const onWheel = (event: WheelEvent) => {
      const current = latest.current;
      if (!current.enabled || event.ctrlKey || event.deltaMode !== 0 || drag.current) return;
      const [movement, cross] = wheelAxes(event);
      if (!dominant(movement, cross)) return;
      event.preventDefault();
      const now = performance.now();
      let burst = wheel.current;
      if (burst && now - burst.at > WHEEL_IDLE_MS) {
        finishWheel(burst);
        burst = null;
        wheel.current = null;
      }
      const magnitude = Math.abs(movement);
      if (burst) burst.at = now;
      if (magnitude < WHEEL_MIN_DELTA || burst?.consumed) return;
      const direction = movement > 0 ? 1 : -1;
      if (!burst) {
        burst = { direction, at: now, distance: 0, consumed: current.settling.current };
        wheel.current = burst;
      }
      if (burst.consumed || direction !== burst.direction) return;

      // Once the card cannot move farther, consume the tail without extending the wait.
      if (burst.distance >= WHEEL_PREVIEW_DISTANCE) return;
      burst.distance = Math.min(burst.distance + magnitude, WHEEL_PREVIEW_DISTANCE);
      current.preview(direction, previewProgress(burst.distance, WHEEL_PREVIEW_DISTANCE));
      settleAfterQuiet(burst);
    };

    const interruptWheel = () => {
      if (!wheel.current || wheel.current.consumed) return;
      window.clearTimeout(wheelTimer.current);
      wheel.current = null;
      latest.current.cancelPreview();
    };

    panel.addEventListener("wheel", blockResidualWheel, { capture: true, passive: false });
    panel.addEventListener("pointerdown", interruptWheel, true);
    panel.addEventListener("keydown", interruptWheel, true);
    toolbar.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      panel.removeEventListener("wheel", blockResidualWheel, true);
      panel.removeEventListener("pointerdown", interruptWheel, true);
      panel.removeEventListener("keydown", interruptWheel, true);
      toolbar.removeEventListener("wheel", onWheel);
      window.clearTimeout(wheelTimer.current);
      wheel.current = null;
    };
  }, [options.panelRef, options.toolbarRef]);

  useEffect(() => {
    drag.current = null;
    if (wheel.current && !wheel.current.consumed) {
      window.clearTimeout(wheelTimer.current);
      wheel.current = null;
      options.rebound();
    }
  }, [options.enabled, options.horizontal, options.resetKey, options.rebound]);

  const axes = (event: PointerEvent) => latest.current.horizontal
    ? [event.clientX, event.clientY] : [event.clientY, event.clientX];

  const finishDrag = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const tracked = drag.current;
    if (!tracked || tracked.id !== event.pointerId) return;
    drag.current = null;
    if (!tracked.direction) return;
    suppressClickUntil.current = performance.now() + 500;
    const [position] = axes(event);
    const distance = (tracked.origin - position) * tracked.direction;
    const flick = distance >= FLICK_DISTANCE && performance.now() - tracked.lastTime < 100
      && -tracked.velocity * tracked.direction >= FLICK_VELOCITY;
    if (!cancelled && latest.current.enabled && (distance >= TOUCH_DISTANCE || flick)) {
      latest.current.navigate(tracked.direction);
    } else latest.current.rebound();
  };

  return {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (!event.isPrimary) {
        if (drag.current?.direction) latest.current.rebound();
        drag.current = null;
        return;
      }
      suppressClickUntil.current = 0;
      if (!latest.current.enabled || latest.current.settling.current
        || event.pointerType === "mouse" || event.button !== 0) return;
      const [origin, crossOrigin] = axes(event);
      drag.current = { id: event.pointerId, origin, crossOrigin, last: origin, lastTime: performance.now(), velocity: 0, travel: TOUCH_DISTANCE };
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const tracked = drag.current;
      if (!tracked || tracked.id !== event.pointerId || !latest.current.enabled) return;
      const [position, cross] = axes(event);
      const movement = position - tracked.origin;
      if (!tracked.direction) {
        const perpendicular = cross - tracked.crossOrigin;
        if (Math.max(Math.abs(movement), Math.abs(perpendicular)) < AXIS_SLOP) return;
        if (!dominant(movement, perpendicular)) {
          drag.current = null;
          suppressClickUntil.current = performance.now() + 500;
          return;
        }
        tracked.direction = movement < 0 ? 1 : -1;
        const current = latest.current;
        const bounds = current.panelRef.current?.getBoundingClientRect();
        if (bounds) {
          const minimum = current.horizontal ? bounds.left : bounds.top;
          const maximum = current.horizontal ? bounds.right : bounds.bottom;
          const edge = tracked.direction === 1 ? minimum : maximum;
          tracked.travel = Math.max(TOUCH_DISTANCE, Math.abs(tracked.origin - edge) - TOUCH_EDGE_RESERVE);
        }
        event.currentTarget.setPointerCapture(event.pointerId);
      }

      const now = performance.now();
      tracked.velocity = (position - tracked.last) / Math.max(1, now - tracked.lastTime);
      tracked.last = position;
      tracked.lastTime = now;
      suppressClickUntil.current = now + 500;
      const progress = previewProgress(-movement * tracked.direction, tracked.travel);
      latest.current.preview(tracked.direction, progress);
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) { finishDrag(event, false); },
    onPointerCancel(event: PointerEvent<HTMLDivElement>) { finishDrag(event, true); },
    onLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
      if (event.target === event.currentTarget) finishDrag(event, true);
    },
    onClickCapture(event: MouseEvent<HTMLDivElement>) {
      if (event.detail === 0 || performance.now() >= suppressClickUntil.current) return;
      suppressClickUntil.current = 0;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
