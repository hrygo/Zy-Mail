import { forwardRef, type InputHTMLAttributes } from "react";

export interface SwitchProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role"> {
  wrapperClassName?: string;
}

/**
 * Unified accessible binary switch built on native `<input type="checkbox" role="switch">`.
 * Always pair with a visible `<label>` or provide `aria-label` / `aria-labelledby`.
 */
export const Switch = forwardRef<HTMLInputElement, SwitchProps>(function Switch(
  { className, wrapperClassName, style, ...props },
  ref,
) {
  return (
    <span
      className={wrapperClassName ? `zy-switch ${wrapperClassName}` : "zy-switch"}
      style={style}
    >
      <input
        {...props}
        ref={ref}
        type="checkbox"
        role="switch"
        className={className ? `zy-switch__input ${className}` : "zy-switch__input"}
      />
      <span className="zy-switch__track" aria-hidden="true" />
    </span>
  );
});
