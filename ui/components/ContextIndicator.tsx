import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ContextUsage } from "../lib/contextUsage";
import { cx } from "../styles";
import { compactNumber } from "./ModelCapabilityIcons";

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const TOUCH_VISIBLE_MS = 3_000;
const EDGE_MARGIN = 8;

/**
 * A ring showing how full the context is, with the numbers in a tooltip that
 * points at it on hover, keyboard focus, tap or hold. The tooltip floats over
 * the lower edge of the Send button, just clear of the button's arrow.
 */
export function ContextIndicator({ usage }: { usage: ContextUsage }) {
  const { used, limit, nearLimit } = usage;
  const buttonRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLSpanElement>(null);
  // "brief" follows a touch, which has no leave event to close the tooltip.
  const [tooltip, setTooltip] = useState<"closed" | "open" | "brief">("closed");
  const label = `${compactNumber.format(used)} of ${compactNumber.format(limit)} tokens`;

  useEffect(() => {
    if (tooltip === "closed") return;
    const close = () => setTooltip("closed");
    // Safari doesn't focus a tapped button, so blur alone can't close it.
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        buttonRef.current?.contains(event.target)
      )
        return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const timer =
      tooltip === "brief" ? setTimeout(close, TOUCH_VISIBLE_MS) : undefined;
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [tooltip]);

  // Center the box on the ring, or as near as the chat's right edge allows.
  useLayoutEffect(() => {
    const ring = buttonRef.current?.getBoundingClientRect();
    const box = boxRef.current;
    const chat = box?.closest("main")?.getBoundingClientRect();
    if (!ring || !box || !chat) return;
    const room = chat.right - EDGE_MARGIN - (ring.left + ring.width / 2);
    box.style.right = `${ring.width / 2 - Math.min(box.offsetWidth / 2, room)}px`;
  }, [tooltip, label]);

  const onTouchEnd = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse") setTooltip("brief");
  };

  return (
    <span className="absolute bottom-0 right-1 size-7">
      <button
        ref={buttonRef}
        type="button"
        aria-label={`Context: ${label}`}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setTooltip("open");
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") setTooltip("closed");
        }}
        onPointerDown={() => setTooltip("open")}
        onPointerUp={onTouchEnd}
        onPointerCancel={onTouchEnd}
        onClick={() =>
          setTooltip((shown) => (shown === "closed" ? "open" : shown))
        }
        // A press and hold must not open the browser's menu.
        onContextMenu={(event) => event.preventDefault()}
        onFocus={(event) => {
          // A touched button keeps focus, and gets it again with the window.
          if (event.currentTarget.matches(":focus-visible")) setTooltip("open");
        }}
        onBlur={() => setTooltip("closed")}
        className={cx(
          "flex size-7 select-none items-center justify-center rounded-lg outline-none [-webkit-touch-callout:none] focus-visible:outline-2 focus-visible:outline-accent-ring",
          nearLimit ? "text-amber-400" : "text-muted-foreground",
        )}
      >
        <svg
          width={16}
          height={16}
          viewBox="0 0 16 16"
          fill="none"
          strokeWidth={2}
          className="-rotate-90"
          aria-hidden="true"
        >
          <circle cx={8} cy={8} r={RADIUS} className="stroke-border" />
          <circle
            cx={8}
            cy={8}
            r={RADIUS}
            stroke="currentColor"
            strokeDasharray={`${Math.min(used / limit, 1) * CIRCUMFERENCE} ${CIRCUMFERENCE}`}
          />
        </svg>
      </button>
      {tooltip !== "closed" && (
        // The button's name already says this.
        <span aria-hidden="true" className="pointer-events-none">
          <span
            ref={boxRef}
            className="absolute bottom-full z-30 whitespace-nowrap rounded-md border border-muted-foreground/50 bg-border px-1.5 py-px text-[0.6875rem] leading-4 text-foreground shadow-[0_0_0_1px_var(--color-surface),0_4px_14px_#000c]"
          >
            {label}
          </span>
          <span className="absolute -top-[3.5px] left-1/2 z-30 size-1.5 -translate-x-1/2 rotate-45 border-b border-r border-muted-foreground/50 bg-border" />
        </span>
      )}
    </span>
  );
}
