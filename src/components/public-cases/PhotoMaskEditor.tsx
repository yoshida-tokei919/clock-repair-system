"use client";

import { useRef, useState, type PointerEvent } from "react";
import { isPhotoMask, maskFitsPhoto, maskGeometry, maxPhotoMasks, minMaskSize, type PhotoMask, type PhotoSize } from "@/lib/public-case-photo-masks";

const button = "rounded border px-2 py-1 disabled:opacity-50";
const colors = { black: "黒", white: "白", gray: "グレー" } as const;
const fill = { black: "#000", white: "#fff", gray: "#808080" } as const;
type Point = { x: number; y: number };
type Corner = [number, number];
const corners: Corner[] = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
type Drag = {
  pointer: number;
  index: number;
  start: Point;
  kind: "add" | "move" | "resize" | "rotate";
  corner?: Corner;
  base: PhotoMask[];
  pending: PhotoMask[] | null;
};

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function wrapAngle(value: number) {
  return value > 180 ? value - 360 : value < -180 ? value + 360 : value;
}

function fitCenter(mask: PhotoMask, size: PhotoSize) {
  const { x, y, extentX, extentY } = maskGeometry(mask, size);
  return { ...mask,
    x: clamp(x, extentX, size.width - extentX) / size.width,
    y: clamp(y, extentY, size.height - extentY) / size.height,
  };
}

function nextMask(drag: Drag, to: Point, masks: PhotoMask[], size: PhotoSize, color: PhotoMask["color"]): PhotoMask {
  const { start, corner } = drag;
  const { width, height } = size;
  const dx = to.x - start.x;
  const dy = to.y - start.y;
  if (drag.kind === "add") {
    return { x: (start.x + dx / 2) / width, y: (start.y + dy / 2) / height,
      width: Math.abs(dx) / width, height: Math.abs(dy) / height, angle: 0, color };
  }
  const mask = masks[drag.index];
  if (drag.kind === "move") return fitCenter({ ...mask, x: mask.x + dx / width, y: mask.y + dy / height }, size);
  const { x, y, halfWidth, halfHeight, cos, sin } = maskGeometry(mask, size);
  if (drag.kind === "rotate") {
    const startAngle = Math.atan2(start.y - y, start.x - x);
    const endAngle = Math.atan2(to.y - y, to.x - x);
    const delta = wrapAngle(Math.round((endAngle - startAngle) * 180 / Math.PI));
    return { ...mask, angle: wrapAngle(mask.angle + delta) };
  }
  const [sideX, sideY] = corner!;
  // Project movement onto the rotated axes and keep the opposite corner anchored.
  const localX = sideX * Math.max(width * minMaskSize - 2 * halfWidth, sideX * (dx * cos + dy * sin));
  const localY = sideY * Math.max(height * minMaskSize - 2 * halfHeight, sideY * (dy * cos - dx * sin));
  return { ...mask, x: (x + (localX * cos - localY * sin) / 2) / width, y: (y + (localX * sin + localY * cos) / 2) / height,
    width: (2 * halfWidth + sideX * localX) / width, height: (2 * halfHeight + sideY * localY) / height };
}

export function PhotoMaskPreview({ src, label, masks, thumbnail = false, before = false }: {
  src: string; label: string; masks: readonly PhotoMask[]; thumbnail?: boolean; before?: boolean;
}) {
  return <PhotoSurface src={src} label={label} masks={before ? [] : masks} thumbnail={thumbnail} />;
}

function PhotoSurface({ src, label, masks, thumbnail, controls, onSize }: {
  src: string; label: string; masks: readonly PhotoMask[]; thumbnail?: boolean;
  onSize?: (size: PhotoSize | null) => void;
  controls?: {
    active: number;
    begin: (event: PointerEvent<SVGElement>, size: PhotoSize, index: number, kind: Drag["kind"], corner?: Corner) => void;
    move: (event: PointerEvent<SVGSVGElement>, size: PhotoSize) => void;
    finish: (event: PointerEvent<SVGSVGElement>) => void;
    cancel: () => void;
  };
}) {
  const [size, setSize] = useState<PhotoSize>();
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="text-amber-800">写真を読み込めませんでした。</span>;
  const ratio = size && size.width / size.height;
  const width = ratio ? `min(100%, ${thumbnail ? 96 * ratio + "px" : (controls ? 54 : 70) * ratio + "vh"})` : undefined;
  return <span className={`flex items-center justify-center bg-slate-100 ${thumbnail ? "h-24" : ""}`}>
    <span className="relative" style={{ width }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- Use the authorized image endpoint directly. */}
      <img src={src} alt={label} loading={thumbnail ? "lazy" : undefined} draggable={false}
        className="block h-auto w-full select-none" style={{ imageOrientation: "from-image", visibility: size ? "visible" : "hidden" }}
        onLoad={({ currentTarget }) => {
          const next = { width: currentTarget.naturalWidth, height: currentTarget.naturalHeight };
          if (!next.width || !next.height) {
            setFailed(true);
            onSize?.(null);
            return;
          }
          setSize(next);
          onSize?.(next);
        }}
        onError={() => { setFailed(true); onSize?.(null); }} />
      {size && (masks.length > 0 || controls) && <svg
        aria-hidden="true" viewBox={`0 0 ${size.width} ${size.height}`}
        className={`absolute inset-0 h-full w-full ${controls ? "touch-none cursor-crosshair" : "pointer-events-none"}`}
        onPointerDown={controls ? (event) => controls.begin(event, size, masks.length, "add") : undefined}
        onPointerMove={controls ? (event) => controls.move(event, size) : undefined}
        onPointerUp={controls?.finish} onPointerCancel={controls?.cancel} onLostPointerCapture={controls?.cancel}>
        {masks.map((mask, index) => {
          const { x, y, halfWidth, halfHeight } = maskGeometry(mask, size);
          const active = controls?.active === index;
          const handle = Math.min(size.width, size.height) * 0.018;
          return <g key={index} transform={`translate(${x} ${y}) rotate(${mask.angle})`}>
            <rect x={-halfWidth} y={-halfHeight} width={2 * halfWidth} height={2 * halfHeight}
              fill={fill[mask.color]} stroke={active ? "#38bdf8" : undefined} vectorEffect="non-scaling-stroke"
              className={controls ? "cursor-move" : undefined}
              onPointerDown={controls ? (event) => controls.begin(event, size, index, "move") : undefined} />
            {controls && active && <>
              {corners.map(([sx, sy]) => <circle key={`${sx}:${sy}`} cx={sx * halfWidth} cy={sy * halfHeight}
                r={handle} fill="#fff" stroke="#0369a1" vectorEffect="non-scaling-stroke" className="cursor-grab"
                onPointerDown={(event) => controls.begin(event, size, index, "resize", [sx, sy])} />)}
              <circle cy={-halfHeight / 2} r={handle} fill="#38bdf8" stroke="#0c4a6e" vectorEffect="non-scaling-stroke"
                className="cursor-grab" onPointerDown={(event) => controls.begin(event, size, index, "rotate")} />
            </>}
          </g>;
        })}
      </svg>}
    </span>
  </span>;
}

export function PhotoMaskEditor({ src, label, initial, onApply, onCancel }: {
  src: string; label: string; initial: PhotoMask[]; onApply: (masks: PhotoMask[]) => void; onCancel: () => void;
}) {
  const [history, setHistory] = useState({ entries: [initial], index: 0 });
  const [active, setActive] = useState(initial.length - 1);
  const [pending, setPending] = useState<PhotoMask[] | null>(null);
  const [before, setBefore] = useState(false);
  const [color, setColor] = useState<PhotoMask["color"]>("black");
  const [angleText, setAngleText] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const drag = useRef<Drag | null>(null);
  const [size, setSize] = useState<PhotoSize | null>(null);
  const committed = history.entries[history.index];
  const base = committed[active];
  const typedAngle = angleText?.trim() ? Number(angleText) : NaN;
  const typedMask = base && angleText !== null ? { ...base, angle: typedAngle } : null;
  const validAngle = typedMask && size && isPhotoMask(typedMask) && maskFitsPhoto(typedMask, size);
  const masks = validAngle ? committed.map((mask, index) => index === active ? typedMask : mask) : committed;
  const selected = masks[active];
  const invalidAngle = angleText !== null && !validAngle;
  const validMasks = size && masks.length <= maxPhotoMasks && masks.every((mask) => isPhotoMask(mask) && maskFitsPhoto(mask, size));

  function commit(next: PhotoMask[]) {
    setHistory(({ entries, index }) => ({ entries: [...entries.slice(Math.max(0, index - 49), index + 1), next],
      index: Math.min(50, index + 1) }));
    setNotice("");
    setAngleText(null);
  }

  function stepHistory(delta: number) {
    if (angleText !== null) {
      setAngleText(null);
      return;
    }
    const index = history.index + delta;
    setHistory({ ...history, index });
    setActive(Math.min(active, history.entries[index].length - 1));
    setAngleText(null);
    setNotice("");
  }

  function replace(mask: PhotoMask) {
    commit(masks.map((current, index) => index === active ? mask : current));
  }

  function angle(value: number) {
    if (!selected || value === selected.angle) return;
    if (!size || !Number.isFinite(value) || value < -180 || value > 180) {
      setNotice("角度は -180〜180° で入力してください。");
      return;
    }
    const mask = { ...selected, angle: value };
    if (!maskFitsPhoto(mask, size)) {
      setNotice("写真内に収まるようにマスクの位置やサイズを調整してください。");
      return;
    }
    replace(mask);
  }

  function point(event: PointerEvent<SVGElement>, svg: SVGSVGElement, size: PhotoSize): Point {
    const bounds = svg.getBoundingClientRect();
    return { x: clamp((event.clientX - bounds.left) * size.width / bounds.width, 0, size.width),
      y: clamp((event.clientY - bounds.top) * size.height / bounds.height, 0, size.height) };
  }

  function begin(event: PointerEvent<SVGElement>, size: PhotoSize, index: number, kind: Drag["kind"], corner?: Corner) {
    if (event.button !== 0 || drag.current || invalidAngle) return;
    event.stopPropagation();
    if (kind === "add" && masks.length >= maxPhotoMasks) {
      setNotice(`マスクは1枚の写真に${maxPhotoMasks}個までです。`);
      return;
    }
    const svg = event.currentTarget.ownerSVGElement ?? event.currentTarget as SVGSVGElement;
    svg.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, index, start: point(event, svg, size), kind, corner, base: masks, pending: null };
    if (validAngle) commit(masks);
    if (kind !== "add") setActive(index);
  }

  function move(event: PointerEvent<SVGSVGElement>, size: PhotoSize) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    const mask = nextMask(current, point(event, event.currentTarget, size), current.base, size, color);
    if (!isPhotoMask(mask) || !maskFitsPhoto(mask, size)) return;
    current.pending = current.kind === "add" ? [...current.base, mask] : current.base.map((existing, index) => index === current.index ? mask : existing);
    setPending(current.pending);
  }

  function cancel() {
    drag.current = null;
    setPending(null);
  }

  function finish(event: PointerEvent<SVGSVGElement>) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    if (current.pending) {
      commit(current.pending);
      setActive(current.index);
    }
    cancel();
  }

  return <div className="space-y-2">
    <p className="text-sm">写真上をドラッグしてマスクを追加します。白い角でサイズ、青い点で角度を調整できます。</p>
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <button type="button" className={button} disabled={(!history.index && angleText === null) || Boolean(pending)} onClick={() => stepHistory(-1)}>元に戻す</button>
      <button type="button" className={button} disabled={history.index === history.entries.length - 1 || angleText !== null || Boolean(pending)} onClick={() => stepHistory(1)}>やり直す</button>
      <button type="button" className={button} disabled={Boolean(pending)} aria-pressed={before} onClick={() => setBefore(!before)}>
        {before ? "マスク後を表示" : "元の写真を表示"}
      </button>
      <span>{before ? "元の写真" : "未保存のマスク編集"}</span>
    </div>
    <PhotoSurface src={src} label={label} masks={before ? [] : pending ?? masks} onSize={setSize}
      controls={before ? undefined : { active: drag.current?.index ?? active, begin, move, finish, cancel }} />
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label>マスク{" "}
        <select className={button} value={active} disabled={before || invalidAngle || Boolean(pending)} onChange={(event) => {
          if (validAngle) commit(masks);
          setActive(Number(event.target.value));
        }}>
          <option value={-1}>新規</option>
          {masks.map((_, index) => <option key={index} value={index}>{index + 1}</option>)}
        </select>
      </label>
      <label>色{" "}
        <select className={button} value={selected?.color ?? color} disabled={before || invalidAngle || Boolean(pending)} onChange={(event) => {
          const next = event.target.value as PhotoMask["color"];
          setColor(next);
          if (selected) replace({ ...selected, color: next });
        }}>
          {Object.entries(colors).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
      </label>
      {selected && <fieldset disabled={before || Boolean(pending)} className="flex flex-wrap items-center gap-1">
        <label>角度{" "}
          <input inputMode="decimal" className="w-20 rounded border px-2 py-1" value={angleText ?? selected.angle}
            aria-invalid={invalidAngle} onChange={(event) => { setAngleText(event.target.value); setNotice(""); }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (validAngle) commit(masks);
              }
            }} />°
        </label>
        <button type="button" className={button} disabled={invalidAngle} aria-label="角度を1度増やす" onClick={() => angle(wrapAngle(selected.angle + 1))}>↑</button>
        <button type="button" className={button} disabled={invalidAngle} aria-label="角度を1度減らす" onClick={() => angle(wrapAngle(selected.angle - 1))}>↓</button>
        <button type="button" className={button} onClick={() => {
          commit(masks.filter((_, index) => index !== active));
          setActive(Math.min(active, masks.length - 2));
        }}>削除</button>
      </fieldset>}
    </div>
    {invalidAngle && <p role="status" className="text-sm text-amber-800">写真に収まる角度（-180〜180°）を入力してください。</p>}
    {!invalidAngle && size && !validMasks && <p role="status" className="text-sm text-amber-800">写真内に収まるようにマスクを調整してください。</p>}
    {notice && <p role="status" className="text-sm text-amber-800">{notice}</p>}
    <div className="flex gap-2">
      <button type="button" className={`${button} bg-blue-800 text-white`} disabled={before || invalidAngle || !validMasks || Boolean(pending)}
        onClick={() => { if (!drag.current) onApply(masks); }}>適用</button>
      <button type="button" className={button} onClick={onCancel}>キャンセル</button>
    </div>
  </div>;
}
