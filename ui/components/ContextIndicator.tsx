import { useEffect, useRef, useState } from "react";
import type { ContextUsage } from "../lib/contextUsage";
import { cx } from "../styles";
import { compactNumber } from "./ModelCapabilityIcons";

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** A ring showing how full the context is, with the numbers on hover, focus or tap. */
export function ContextIndicator({ usage }: { usage: ContextUsage }) {
  const { used, limit, nearLimit } = usage;
  const rootRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const label = `${compactNumber.format(used)} of ${compactNumber.format(limit)} tokens`;

  useEffect(() => {
    if (!open) return;
    // Safari doesn't focus a tapped button, so blur alone can't close it.
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        rootRef.current?.contains(event.target)
      )
        return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <span
      ref={rootRef}
      className="absolute bottom-0 right-1 size-7"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setOpen(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={`Context: ${label}`}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className={cx(
          "flex size-7 items-center justify-center rounded-lg outline-none focus-visible:outline-2 focus-visible:outline-accent-ring",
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
      {open && (
        <span
          // The button's name already says this.
          aria-hidden="true"
          className="absolute inset-y-0 right-full z-30 flex items-center pr-1"
        >
          <span className="whitespace-nowrap rounded-md border border-border bg-surface px-2 py-1 text-xs text-foreground">
            {label}
          </span>
        </span>
      )}
    </span>
  );
}
