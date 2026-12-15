import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Globe, Laptop } from "lucide-react";
import type { Host } from "./api";

export function TaskHostPicker({
  hostId,
  hosts,
  disabled,
  hostConnectionStatus,
  onSelect,
}: {
  hostId: string;
  hosts: Host[];
  disabled?: boolean;
  hostConnectionStatus?: (id: string) => "connected" | "failed" | "connecting";
  onSelect: (hostId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const active = hosts.find((h) => h.id === hostId) ?? hosts[0];
  const labelFor = (host: Host) => (host.id === "local" ? "本机" : host.name);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!active) return null;

  return (
    <div className="task-host-picker" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="task-host-trigger"
        aria-label="选择执行主机"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {active.id === "local" ? <Laptop size={15} /> : <Globe size={15} />}
        <strong>{labelFor(active)}</strong>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div
          className="task-project-menu task-host-menu"
          id={id}
          role="listbox"
          aria-label="选择执行主机"
        >
          <div className="task-project-list">
            {hosts.map((host) => {
              const selected = host.id === active.id;
              const status = hostConnectionStatus?.(host.id);
              return (
                <button
                  key={host.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={selected ? "active" : ""}
                  onClick={() => {
                    onSelect(host.id);
                    setOpen(false);
                    trigger.current?.focus();
                  }}
                >
                  {host.id === "local" ? (
                    <Laptop size={15} />
                  ) : (
                    <Globe size={15} />
                  )}
                  <span className="task-project-name">{labelFor(host)}</span>
                  <small>
                    {host.id === "local"
                      ? "本地"
                      : status === "failed"
                        ? "离线"
                        : status === "connecting"
                          ? "连接中"
                          : "SSH"}
                  </small>
                  {selected && <Check size={14} />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
