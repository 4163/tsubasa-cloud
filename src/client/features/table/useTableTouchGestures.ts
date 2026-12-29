import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { defaultRangeExtractor, type Range } from '@tanstack/react-virtual';
import { getPressTransitionMs, schedulePressRelease } from '../../hooks/useTapActivation.js';
import type { DragItemPayload } from '../../utils/virtualPath.js';
import { isModalActive } from '../../utils/workspaceHelpers.js';
import {
  dragItem,
  dropTableItems,
  getDragPayload,
  touchDropTarget,
  type SelectableItem,
  type TableDropActions,
  type TableItem,
} from './tableDrag.js';

const HOLD_MS = 400;
const DRAG_HOLD_MS = 800;
const PRESS_SLOP_PX = 10;
const ARMED_DRAG_PX = 8;
const EDGE_SCROLL_PX = 48;
const MAX_SCROLL_PX_PER_SECOND = 720;
const COMPAT_CLICK_MS = 700;
const ROW_CONTROL = 'button, input, select, textarea, a, [contenteditable], [role="button"]';

interface GestureOptions extends TableDropActions {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  poolId: number | null;
  path: string;
  searchQuery: string;
  items: TableItem[];
  selectableItems: SelectableItem[];
  selectedIds: ReadonlySet<string>;
  transferringFileIds?: ReadonlySet<string>;
  transferringFolderIds?: ReadonlySet<string>;
  onSelect: (id: string, multi: boolean) => void;
  onNavigate: (path: string) => void;
}

function suppressCompatibilityClick(pointerId: number, row: HTMLElement, x: number, y: number) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const clear = () => {
    controller.abort();
    window.clearTimeout(timer);
  };
  const timer = window.setTimeout(clear, COMPAT_CLICK_MS);
  window.addEventListener('pointerdown', clear, options);
  window.addEventListener('click', event => {
    if (event.detail === 0 || event.pointerType === 'mouse') return;
    if (event.pointerId !== pointerId && !row.contains(event.target as Node) &&
        Math.hypot(event.clientX - x, event.clientY - y) > PRESS_SLOP_PX) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    clear();
  }, options);
  return clear;
}

function isEligible(item: DragItemPayload, options: GestureOptions): boolean {
  const busy = item.kind === 'file' ? options.transferringFileIds : options.transferringFolderIds;
  return !item.isTrashed && !busy?.has(item.id);
}

function hasSelectableSelection(selectedIds: ReadonlySet<string>): boolean {
  return selectedIds.size > (selectedIds.has('__parent__') ? 1 : 0);
}

function scrollSpeed(viewport: HTMLElement, x: number, y: number): number {
  const { left, right, top, bottom } = viewport.getBoundingClientRect();
  if (x < left || x > right || y < top || y > bottom) return 0;
  const edge = Math.min((bottom - top) / 2, EDGE_SCROLL_PX);
  if (!edge) return 0;
  const ratio = Math.max(0, 1 - (bottom - y) / edge) - Math.max(0, 1 - (y - top) / edge);
  if (ratio && document.elementFromPoint(x, y)?.closest('[data-touch-drop-strip="true"]')) return 0;
  return MAX_SCROLL_PX_PER_SECOND * ratio;
}

export function useTableTouchGestures(options: GestureOptions) {
  const { viewportRef, poolId, path, searchQuery } = options;
  const latest = useRef(options);
  latest.current = options;
  const chipRef = useRef<HTMLDivElement>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [pinnedIndex, setPinnedIndex] = useState<number | null>(null);
  const active = useRef<{ cancel: () => void; valid: () => boolean; blockPan: boolean } | null>(null);
  const clearClick = useRef<(() => void) | null>(null);

  const rangeExtractor = useCallback((range: Range) => {
    const indices = defaultRangeExtractor(range);
    if (pinnedIndex !== null && pinnedIndex < range.count) {
      if (pinnedIndex < indices[0]) indices.unshift(pinnedIndex);
      else if (pinnedIndex > indices[indices.length - 1]) indices.push(pinnedIndex);
    }
    return indices;
  }, [pinnedIndex]);

  useLayoutEffect(() => {
    if (active.current && !active.current.valid()) active.current.cancel();
  });

  useLayoutEffect(() => () => {
    active.current?.cancel();
  }, [poolId, path, searchQuery]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const handleTouchMove = (event: TouchEvent) => {
      if (active.current?.blockPan && event.cancelable) event.preventDefault();
    };
    viewport.addEventListener('touchmove', handleTouchMove, { passive: false });
    return () => {
      viewport.removeEventListener('touchmove', handleTouchMove);
      clearClick.current?.();
    };
  }, [viewportRef]);

  const handleTouchPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return;
    const viewport = event.currentTarget;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(ROW_CONTROL)) return;
    const row = target.closest<HTMLElement>('[data-row="true"]');
    if (!row || poolId === null || viewport.closest('[inert]') || isModalActive()) return;
    const wrapper = row.closest<HTMLElement>('[role="row"]') ?? row;
    const index = Number(wrapper.getAttribute('aria-rowindex')) - 2;
    const item = options.items[index];
    if (!item || item.kind !== row.dataset.itemKind) return;
    const id = item.kind === 'parent' ? '__parent__' : item.data.id;
    if (id !== row.dataset.itemId) return;

    const downAt = performance.now();
    row.dataset.pressed = 'true';
    const effectiveMs = Math.min(100, getPressTransitionMs(wrapper));
    const { pointerId, clientX: startX, clientY: startY } = event;
    const controller = new AbortController();
    const capture = { capture: true, signal: controller.signal };
    const pointer = new AbortController();
    const pointerCapture = { capture: true, signal: pointer.signal };
    let x = startX;
    let y = startY;
    let armX = startX;
    let armY = startY;
    let expectedTop = viewport.scrollTop;
    let scrollPosition = expectedTop;
    const initialLeft = viewport.scrollLeft;
    let armed = false;
    let moved = false;
    let payload: DragItemPayload[] | null = null;
    let highlight: HTMLElement | null = null;
    let frame = 0;
    let lastFrame = 0;
    let checkedItems = options.selectableItems;
    const wasDraggable = row.draggable;
    row.draggable = false;

    const matchesItem = (candidate: TableItem) => {
      if (item.kind === 'parent') return candidate.kind === 'parent' && candidate.path === item.path;
      return candidate.kind === item.kind && candidate.data.id === id &&
        candidate.data.virtualPath === item.data.virtualPath;
    };

    const pendingItem = () => {
      const state = latest.current;
      if (!viewport.contains(row) || !row.isConnected || row.closest('[inert]') || isModalActive() ||
          row.dataset.itemId !== id || row.dataset.itemKind !== item.kind ||
          state.poolId !== poolId || state.path !== path || state.searchQuery !== searchQuery ||
          viewport.scrollTop !== expectedTop || viewport.scrollLeft !== initialLeft ||
          (item.kind !== 'parent' && hasSelectableSelection(state.selectedIds))) return;
      return state.items === options.items ? item : state.items.find(matchesItem);
    };

    const valid = () => {
      if (pointer.signal.aborted) return Boolean(pendingItem());
      const state = latest.current;
      const current = state.items[index];
      if (!row.isConnected || viewport.closest('[inert]') || !current || !matchesItem(current)) return false;
      if (payload && checkedItems !== state.selectableItems) {
        const remaining = new Map(state.selectableItems.map(entry => [entry.data.id, entry]));
        if (payload.some(entry => {
          const match = remaining.get(entry.id);
          return match?.kind !== entry.kind || match.data.virtualPath !== entry.virtualPath;
        })) return false;
        checkedItems = state.selectableItems;
      }
      return true;
    };

    function setHighlight(next: HTMLElement | null) {
      if (next === highlight) return;
      highlight?.removeAttribute('data-drop-active');
      highlight = next;
      highlight?.setAttribute('data-drop-active', 'true');
    }

    const releasePointer = () => {
      if (pointer.signal.aborted) return;
      pointer.abort();
      window.clearTimeout(holdTimer);
      window.clearTimeout(dragTimer);
      cancelAnimationFrame(frame);
      if (row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId);
      if (wasDraggable && !row.dataset.dragDisabled) row.draggable = true;
      if (armed) setArmedId(null);
      if (payload) {
        setPinnedIndex(null);
        setHighlight(null);
        delete document.documentElement.dataset.touchDragging;
        if (chipRef.current) chipRef.current.hidden = true;
      }
      clearClick.current?.();
      clearClick.current = suppressCompatibilityClick(pointerId, row, x, y);
    };

    const cancel = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      observer.disconnect();
      active.current = null;
      releasePointer();
      delete row.dataset.pressed;
    };

    const activate = () => {
      const live = pendingItem();
      cancel();
      if (live?.kind === 'parent') latest.current.onNavigate(live.path);
      else if (live?.kind === 'folder') latest.current.onNavigate(live.data.virtualPath);
    };

    function updateDrag(time: number) {
      frame = 0;
      if (!payload || controller.signal.aborted) return;
      const chip = chipRef.current;
      if (chip) {
        const left = Math.max(0, Math.min(window.innerWidth - chip.offsetWidth, x - chip.offsetWidth / 2));
        chip.style.transform = `translate3d(${left}px, ${Math.max(0, y - chip.offsetHeight - 20)}px, 0)`;
      }
      if (moved) {
        const speed = scrollSpeed(viewport, x, y);
        if (speed && viewport.scrollTop === expectedTop) {
          const limit = viewport.scrollHeight - viewport.clientHeight;
          const delta = speed * Math.max(0, Math.min(time - lastFrame, 40)) / 1000;
          scrollPosition = Math.max(0, Math.min(scrollPosition + delta, limit));
          viewport.scrollTop = scrollPosition;
          expectedTop = viewport.scrollTop;
          if (speed > 0 ? scrollPosition < limit : scrollPosition > 0) {
            frame = requestAnimationFrame(updateDrag);
          }
        }
        setHighlight(touchDropTarget(x, y, payload, latest.current));
      }
      lastFrame = time;
    }

    const startDrag = () => {
      const current = latest.current;
      if (payload || !armed || item.kind === 'parent' || item.kind === 'trash' ||
          (!current.onMoveItems && !current.onDropItemsToTrash) || row.dataset.dragDisabled) return;
      const isSelected = current.selectedIds.has(id);
      const group = getDragPayload(dragItem(item), current.selectedIds, current.selectableItems);
      if (!group.length || (isSelected && group.length !== current.selectedIds.size) ||
          !group.every(entry => isEligible(entry, current))) return;
      payload = group;
      setPinnedIndex(index);
      document.documentElement.dataset.touchDragging = 'true';
      const chip = chipRef.current;
      if (chip) {
        chip.textContent = group.length === 1 ? group[0].name : `${group.length} items`;
        chip.hidden = false;
      }
      lastFrame = performance.now();
      frame = requestAnimationFrame(updateDrag);
    };

    const holdTimer = window.setTimeout(() => {
      armed = true;
      delete row.dataset.pressed;
      armX = x;
      armY = y;
      if (item.kind === 'parent') return;
      setArmedId(id);
      navigator.vibrate?.(10);
      if (active.current && !row.dataset.dragDisabled &&
          (latest.current.onMoveItems || latest.current.onDropItemsToTrash)) {
        active.current.blockPan = true;
      }
    }, HOLD_MS);
    const dragTimer = window.setTimeout(startDrag, DRAG_HOLD_MS);
    const observer = new MutationObserver(() => {
      if (!valid() || isModalActive()) cancel();
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'inert'] });
    const track = row.closest('[data-file-table-track]');
    if (track) observer.observe(track, { childList: true });
    observer.observe(wrapper, { childList: true });
    active.current = { cancel, valid, blockPan: false };

    window.addEventListener('pointermove', move => {
      if (move.pointerId !== pointerId) return;
      x = move.clientX;
      y = move.clientY;
      if (!armed) {
        if (Math.hypot(x - startX, y - startY) > PRESS_SLOP_PX) cancel();
      } else if (!moved && Math.hypot(x - armX, y - armY) >= ARMED_DRAG_PX) {
        moved = true;
        startDrag();
        if (!payload) cancel();
      }
      if (payload && !frame) frame = requestAnimationFrame(updateDrag);
    }, pointerCapture);
    window.addEventListener('pointerup', up => {
      if (up.pointerId !== pointerId) return;
      x = up.clientX;
      y = up.clientY;
      const current = latest.current;
      if (!valid() || isModalActive() || (!armed && Math.hypot(x - startX, y - startY) > PRESS_SLOP_PX)) {
        cancel();
        return;
      }
      if (payload) {
        const destination = moved ? touchDropTarget(x, y, payload, current) : null;
        cancel();
        if (destination && payload.every(entry => isEligible(entry, current))) {
          dropTableItems(destination, payload, current);
        }
        return;
      }
      if (armed || item.kind === 'trash' || (item.kind !== 'parent' && hasSelectableSelection(current.selectedIds))) {
        cancel();
        if (item.kind !== 'parent') current.onSelect(id, true);
        return;
      }
      releasePointer();
      schedulePressRelease({
        element: row, transitionElement: wrapper, downAt, effectiveMs, signal: controller.signal,
      }, activate);
    }, pointerCapture);
    window.addEventListener('pointerdown', next => {
      if (pointer.signal.aborted && item.kind !== 'file' && next.isPrimary && next.button === 0 &&
          (next.pointerType === 'touch' || next.pointerType === 'pen') &&
          next.target instanceof Element && row.contains(next.target) &&
          !next.target.closest(ROW_CONTROL) && pendingItem()) {
        next.preventDefault();
        next.stopPropagation();
        clearClick.current?.();
        clearClick.current = suppressCompatibilityClick(next.pointerId, row, next.clientX, next.clientY);
        return;
      }
      cancel();
    }, capture);
    window.addEventListener('pointercancel', cancel, pointerCapture);
    window.addEventListener('lostpointercapture', lost => {
      if (lost.pointerId === pointerId) cancel();
    }, pointerCapture);
    window.addEventListener('blur', cancel, { signal: controller.signal });
    window.addEventListener('pagehide', cancel, { signal: controller.signal });
    document.addEventListener('visibilitychange', cancel, capture);
    window.addEventListener('keydown', key => {
      if (key.key === 'Escape') {
        key.stopPropagation();
        cancel();
      }
    }, capture);
    viewport.addEventListener('scroll', () => {
      if (pointer.signal.aborted || viewport.scrollTop !== expectedTop || viewport.scrollLeft !== initialLeft) cancel();
    }, capture);
    row.addEventListener('contextmenu', menu => menu.preventDefault(), pointerCapture);
    row.addEventListener('dragstart', drag => drag.preventDefault(), pointerCapture);
    if (event.nativeEvent.isTrusted) row.setPointerCapture(pointerId);
  };

  return { handleTouchPointerDown, armedId, rangeExtractor, chipRef };
}
