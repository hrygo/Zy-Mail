import React from "react";

type Identified = { id: string };

type WorkspaceListProps<T extends Identified> = {
  ariaLabel: string;
  items: T[];
  selectedId?: string | null;
  onSelect: (item: T) => void;
  renderItem: (item: T) => React.ReactNode;
};

export function WorkspaceList<T extends Identified>({ ariaLabel, items, selectedId, onSelect, renderItem }: WorkspaceListProps<T>) {
  return (
    <div className="workspace-list" role="listbox" aria-label={ariaLabel}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={item.id === selectedId}
          className="workspace-list__item"
          onClick={() => onSelect(item)}
        >
          {renderItem(item)}
        </button>
      ))}
    </div>
  );
}
