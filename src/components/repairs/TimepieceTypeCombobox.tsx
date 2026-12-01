"use client";

import { useEffect, useId, useState } from "react";
import { TIMEPIECE_TYPE_CHOICES } from "@/lib/timepiece-type";

export function TimepieceTypeCombobox({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const id = useId();
  const close = () => { setOpen(false); setActiveIndex(null); };
  useEffect(() => {
    if (open && activeIndex !== null) document.getElementById(`${id}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, id, open]);
  return <div className="relative" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) close(); }}>
    <input className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm" value={value}
      role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={id}
      aria-activedescendant={open && activeIndex !== null ? `${id}-${activeIndex}` : undefined} disabled={disabled}
      placeholder="空欄は腕時計" onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
      onChange={(event) => { onChange(event.target.value); setActiveIndex(null); setOpen(true); }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setOpen(true);
          setActiveIndex((index) => index === null || !open ? 0 : Math.min(index + 1, TIMEPIECE_TYPE_CHOICES.length - 1));
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          setOpen(true);
          setActiveIndex((index) => index === null || !open ? TIMEPIECE_TYPE_CHOICES.length - 1 : Math.max(index - 1, 0));
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (open && activeIndex !== null) { onChange(TIMEPIECE_TYPE_CHOICES[activeIndex]); close(); }
        } else if (event.key === "Escape" || event.key === "Tab") close();
      }} />
    {open && <div id={id} role="listbox" className="absolute z-30 mt-1 max-h-48 w-full overflow-y-auto rounded-md border bg-white shadow-lg">
      {TIMEPIECE_TYPE_CHOICES.map((choice, index) => <button key={choice} id={`${id}-${index}`} type="button" role="option" tabIndex={-1} aria-selected={choice === value}
        className={`block w-full px-3 py-2 text-left text-sm hover:bg-blue-50 ${activeIndex === index ? "bg-blue-100" : ""}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { onChange(choice); close(); }}>{choice}</button>)}
    </div>}
  </div>;
}
