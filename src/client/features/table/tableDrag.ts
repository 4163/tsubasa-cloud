import type { ClientFileRecord, ClientFolder } from '../../types.js';
import {
  canDropInternalItemsToPath,
  filterMovableItemsToPath,
  type DragItemPayload,
} from '../../utils/virtualPath.js';

export type TableItem =
  | { kind: 'parent'; path: string }
  | { kind: 'folder'; data: ClientFolder }
  | { kind: 'file' | 'trash'; data: ClientFileRecord };

export type SelectableItem = Exclude<TableItem, { kind: 'parent' }>;

export function dragItem(item: SelectableItem): DragItemPayload {
  const { id, name, virtualPath } = item.data;
  return {
    kind: item.kind === 'folder' ? 'folder' : 'file',
    id,
    name,
    virtualPath,
    ...(item.kind === 'trash' ? { isTrashed: true } : {}),
  };
}

export function getDragPayload(
  source: DragItemPayload,
  selection: ReadonlySet<string>,
  items: readonly SelectableItem[]
): DragItemPayload[] {
  if (!selection.has(source.id) || selection.size === 1) return [source];
  return items.filter(item => selection.has(item.data.id)).map(dragItem);
}

export interface TableDropActions {
  onMoveItems?: (items: Array<Pick<DragItemPayload, 'kind' | 'id'>>, targetPath: string) => Promise<void> | void;
  onDropItemsToTrash?: (items: DragItemPayload[]) => Promise<void> | void;
}

export function touchDropTarget(
  x: number,
  y: number,
  payload: DragItemPayload[],
  actions: TableDropActions
): HTMLElement | null {
  const target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-drop-path], [data-drop-trash="true"]');
  if (!target || target.closest('[inert], :disabled, [aria-disabled="true"]')) return null;
  if (target.dataset.dropTrash === 'true') return actions.onDropItemsToTrash ? target : null;
  const path = target.dataset.dropPath;
  return path && actions.onMoveItems && canDropInternalItemsToPath(path, payload) ? target : null;
}

export function dropTableItems(
  target: HTMLElement,
  payload: DragItemPayload[],
  actions: TableDropActions
): void {
  if (target.dataset.dropTrash === 'true') {
    void actions.onDropItemsToTrash?.(payload);
    return;
  }
  const path = target.dataset.dropPath;
  if (!path) return;
  const { validItems, normalizedTarget } = filterMovableItemsToPath(payload, path, item => item.virtualPath);
  if (validItems.length) {
    void actions.onMoveItems?.(validItems.map(({ kind, id }) => ({ kind, id })), normalizedTarget);
  }
}
