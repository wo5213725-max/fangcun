import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  ariaLabel,
  tall = false,
  busy = false,
  headerAction,
  className = "",
  children,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  ariaLabel?: string;
  tall?: boolean;
  busy?: boolean;
  headerAction?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const sheetRef = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const sheet = sheetRef.current;
    const focusable = sheet?.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (focusable ?? sheet)?.focus();
    return () => {
      previousFocus.current?.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  return (
    <div
      className="m2-scrim"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel ?? title ?? "操作面板"}
        className={`m2-sheet ${tall ? "is-tall" : ""} ${className}`}
      >
        <span className="m2-handle" aria-hidden="true" />
        {(title || headerAction) && (
          <header className="m2-sheet-head">
            <div className="m2-sheet-title">
              {subtitle && <small>{subtitle}</small>}
              {title && <h2>{title}</h2>}
            </div>
            <div className="m2-sheet-head-actions">
              {headerAction}
              <button
                type="button"
                className="m2-ib"
                disabled={busy}
                onClick={onClose}
                aria-label="关闭"
              >
                <X size={18} />
              </button>
            </div>
          </header>
        )}
        <div className="m2-sheet-body">{children}</div>
      </section>
    </div>
  );
}
