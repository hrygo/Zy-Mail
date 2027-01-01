import { forwardRef, type ButtonHTMLAttributes, type MouseEvent } from "react";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "danger"
  | "tint-blue"
  | "tint-green"
  | "tint-amber"
  | "tint-rose";

export type ButtonSize = "xs" | "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  iconOnly?: boolean;
  pill?: boolean;
  loading?: boolean;
  focusableDisabled?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "secondary",
    size = "sm",
    iconOnly = false,
    pill = false,
    loading = false,
    focusableDisabled = false,
    type = "button",
    disabled,
    onClick,
    className,
    "aria-busy": ariaBusyProp,
    "aria-disabled": ariaDisabledProp,
    ...rest
  },
  ref,
) {
  const isAriaDisabled = ariaDisabledProp === true || ariaDisabledProp === "true";
  const isNativeDisabled = Boolean(disabled) || (loading && !focusableDisabled);
  const effectiveAriaDisabled = loading && focusableDisabled ? true : (isAriaDisabled || undefined);
  const effectiveAriaBusy = loading ? true : ariaBusyProp;
  const blocked = isNativeDisabled || loading || isAriaDisabled;

  const classes = [
    "btn",
    `btn-${size}`,
    `btn-${variant}`,
    iconOnly ? "btn-icon" : "",
    pill ? "btn-pill" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (blocked) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onClick?.(event);
  };

  return (
    <button
      {...rest}
      ref={ref}
      type={type}
      disabled={isNativeDisabled}
      aria-disabled={effectiveAriaDisabled}
      aria-busy={effectiveAriaBusy}
      className={classes}
      onClick={handleClick}
    />
  );
});
