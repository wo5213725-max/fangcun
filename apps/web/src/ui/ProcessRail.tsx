import type { ReactNode } from "react";

export interface RailNode {
  id: string;
  label: string;
  active?: boolean;
}

export function ProcessRail({
  title,
  nodes,
  open,
  onToggle,
  children,
}: {
  title: string;
  nodes: readonly RailNode[];
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className={`m2-rail ${open ? "is-open" : ""}`}>
      <button
        type="button"
        className="m2-rail-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span>{title}</span>
        <em>{open ? "收起" : "展开全部"}</em>
      </button>
      {!open && nodes.length > 0 && (
        <div className="m2-nodes">
          {nodes.map((node) => (
            <div key={node.id} className={`m2-node ${node.active ? "is-now" : "is-done"}`}>
              <span className={node.active ? "m2-shim" : ""}>{node.label}</span>
            </div>
          ))}
        </div>
      )}
      {open && <div className="m2-rail-body">{children}</div>}
    </div>
  );
}
