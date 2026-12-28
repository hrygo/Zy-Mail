import type { ReactNode } from "react";

export interface SubToolbarProps {
  leading?: ReactNode;
  trailing?: ReactNode;
  /** When batch mode is active, replaces leading + trailing in place while keeping height locked at 40px. */
  batchBar?: ReactNode;
  className?: string;
  "aria-label"?: string;
}

export function SubToolbar({
  leading,
  trailing,
  batchBar,
  className,
  "aria-label": ariaLabel = "列表筛选与操作",
}: SubToolbarProps) {
  const classes = className ? `zy-subtoolbar ${className}` : "zy-subtoolbar";

  return (
    <div
      className={classes}
      role="toolbar"
      aria-label={ariaLabel}
      data-batch-active={batchBar ? "true" : "false"}
    >
      {batchBar ? (
        <div className="zy-subtoolbar__batch">{batchBar}</div>
      ) : (
        <>
          <div className="zy-subtoolbar__leading">{leading}</div>
          {trailing ? <div className="zy-subtoolbar__trailing">{trailing}</div> : null}
        </>
      )}
    </div>
  );
}
