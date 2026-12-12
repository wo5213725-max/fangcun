import type { ReactNode } from "react";

export interface RailNode {
  id: string;
  label: string;
  active?: boolean;
}

export interface RailChecklistItem {
  title: string;
  status: "done" | "in_progress" | "pending" | "skipped" | "failed";
}

function checklistGlyph(status: RailChecklistItem["status"]): string {
  if (status === "done") return "✓";
  if (status === "in_progress") return "●";
  if (status === "skipped") return "–";
  if (status === "failed") return "!";
  return "○";
}

export function ProcessRail({
  title,
  subtitle,
  checklist,
  nodes,
  open,
  onToggle,
  children,
}: {
  title: string;
  subtitle?: string;
  checklist?: readonly RailChecklistItem[];
  nodes: readonly RailNode[];
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const doneCount = checklist ? checklist.filter((item) => item.status === "done").length : 0;
  return (
    <div className={`m2-rail ${open ? "is-open" : ""}`}>
      <button
        type="button"
        className="m2-rail-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="m2-rail-title">
          <strong>{title}</strong>
          {subtitle && <small className="m2-rail-meta tnum">{subtitle}</small>}
        </span>
        <em>{open ? "收起" : "展开全部"}</em>
      </button>
      {checklist && checklist.length > 0 && (
        <div className="m2-steps" aria-label="步骤清单">
          <div className="m2-steps-head tnum">
            <span>步骤清单</span>
            <span>{doneCount}/{checklist.length}</span>
          </div>
          <ul className="m2-steps-list">
            {checklist.map((item, idx) => (
              <li key={`${idx}-${item.title}`} className={`m2-step-item is-${item.status}`}>
                <span className="m2-step-mark" aria-hidden="true">{checklistGlyph(item.status)}</span>
                <span className="m2-step-text">{item.title}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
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
