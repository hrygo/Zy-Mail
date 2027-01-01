import type { HTMLAttributes, ReactNode } from "react";

export type KbdSize = "sm" | "md";
export type KbdVariant = "default" | "inverted";

export interface KbdProps extends HTMLAttributes<HTMLElement> {
  size?: KbdSize;
  variant?: KbdVariant;
  children: ReactNode;
}

/**
 * Semantic monospace keycap primitive (`<kbd>`) with tabular numerals.
 */
export function Kbd({
  size = "md",
  variant = "default",
  className,
  children,
  ...props
}: KbdProps) {
  const classes = [
    "zy-kbd",
    size === "sm" ? "zy-kbd--sm" : "zy-kbd--md",
    variant === "inverted" ? "zy-kbd--inverted" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <kbd {...props} className={classes}>
      {children}
    </kbd>
  );
}
