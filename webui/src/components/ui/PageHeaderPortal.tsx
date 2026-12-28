import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useHeaderSlots } from "../HeaderSlotContext";

export interface PageHeaderPortalProps {
  leading?: ReactNode;
  trailing?: ReactNode;
  /** When rendered outside HeaderSlotProvider (e.g., isolated unit tests), render an inline fallback header by default. */
  fallbackInline?: boolean;
  className?: string;
}

export function PageHeaderPortal({
  leading,
  trailing,
  fallbackInline = true,
  className,
}: PageHeaderPortalProps) {
  const { leadingEl, trailingEl } = useHeaderSlots();

  if (leadingEl || trailingEl) {
    return (
      <>
        {leading && leadingEl ? createPortal(leading, leadingEl) : null}
        {trailing && trailingEl ? createPortal(trailing, trailingEl) : null}
      </>
    );
  }

  if (!fallbackInline || (!leading && !trailing)) {
    return null;
  }

  return (
    <header
      className={className ? `zy-page-header-fallback ${className}` : "zy-page-header-fallback"}
      data-testid="page-header-fallback"
    >
      {leading ? <div className="zy-page-header-fallback__leading">{leading}</div> : null}
      {trailing ? <div className="zy-page-header-fallback__trailing">{trailing}</div> : null}
    </header>
  );
}
