export const ACTION_PORTAL_EXPAND_HYSTERESIS_PX = 8;

export function resolvePortalCompact(
  expandedWidth: number,
  availableWidth: number,
  wasCompact: boolean,
): boolean {
  if (availableWidth <= 0) return wasCompact;
  return expandedWidth + (wasCompact ? ACTION_PORTAL_EXPAND_HYSTERESIS_PX : 0) > availableWidth;
}
