import { useEffect, useRef, useState } from "react";
import type { ContextUsage } from "../lib/contextUsage";
import { cx } from "../styles";
import { compactNumber } from "./ModelCapabilityIcons";

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const TOUCH_VISIBLE_MS = 3_000;

/**
 * A ring showing how full the context is, with the numbers in a tooltip above
 * the composer on hover, keyboard focus, tap or hold. Both are placed against
 * the composer, their nearest positioned ancestor.
 */
export function ContextIndicator({ usage }: { usage: ContextUsage }) {
  const { used, limit, nearLimit } = usage;
  const buttonRef = useRef<HTMLButtonElement>(null);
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

  const onTouchEnd = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse") setTooltip("brief");
  };

  return (
    <>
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
          "absolute bottom-1 right-3.5 flex size-7 select-none items-center justify-center rounded-lg outline-none [-webkit-touch-callout:none] focus-visible:outline-2 focus-visible:outline-accent-ring",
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
        <span
          // The button's name already says this.
          aria-hidden="true"
          className="pointer-events-none absolute bottom-[calc(100%+6px)] right-0 z-30 whitespace-nowrap rounded-md border border-border bg-surface px-1.5 py-0.5 text-[0.6875rem] leading-4 text-foreground shadow-[0_3px_12px_#0004]"
        >
          {label}
        </span>
      )}
    </>
  );
}
