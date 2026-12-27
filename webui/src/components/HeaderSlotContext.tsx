import { createContext, useContext } from "react";

export interface HeaderSlotContextValue {
  leadingEl: HTMLDivElement | null;
  trailingEl: HTMLDivElement | null;
}

export const HeaderSlotContext = createContext<HeaderSlotContextValue>({
  leadingEl: null,
  trailingEl: null,
});

export function useHeaderSlots(): HeaderSlotContextValue {
  return useContext(HeaderSlotContext);
}
