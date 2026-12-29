import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../../tokens.stylex.js';

export const rowStyles = stylex.create({
  gutterCell: {
    width: '16px',
    flexShrink: 0,
    height: '100%',
    boxSizing: 'border-box',
    cursor: 'default',
    backgroundColor: 'transparent',
    userSelect: 'none',
    '@media (max-width: 768px)': {
      display: 'none',
    },
    '@media (pointer: coarse)': {
      display: 'none',
    },
  },
  headerGrid: {
    gridTemplateColumns: layout.tableGridColumns,
    '@media (min-width: 1080px)': {
      '@media (pointer: coarse)': {
        gridTemplateColumns: layout.tableGridColumnsCoarse,
      },
    },
    '@media (min-width: 900px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          gridTemplateColumns: layout.tableGridColumnsCoarseCompact,
        },
      },
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 899px)': {
        '@media (pointer: coarse)': {
          gridTemplateColumns: layout.tableHeaderColumnsCoarseNarrow,
        },
      },
    },
    '@media (max-width: 768px)': {
      gridTemplateColumns: layout.mobileTableHeaderColumns,
      '@media (max-width: 379px)': {
        gridTemplateColumns: layout.mobileTableHeaderWrappedColumns,
      },
    },
  },
  headerLabel: {
    '@media (min-width: 769px)': {
      '@media (pointer: fine)': {
        marginLeft: '-4px',
      },
      '@media (pointer: coarse)': {
        '@media (max-width: 899px)': {
          width: '100%',
          paddingLeft: 0,
          paddingRight: 0,
          justifyContent: 'center',
        },
      },
    },
  },
  headerActions: {
    '@media (max-width: 768px)': {
      display: 'none',
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 899px)': {
        '@media (pointer: coarse)': {
          display: 'none',
        },
      },
    },
  },
  rowWrapper: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    height: layout.tableRowHeight,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'transparent',
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'stretch',
    boxSizing: 'border-box',
    backgroundColor: 'transparent',
    '@media (hover: hover) and (pointer: fine)': {
      ':has([data-row="true"]:hover)': {
        backgroundColor: colors.rowHover,
      },
    },
    userSelect: 'none',
    transition: motion.transitionFast,
    ':has([data-row="true"][data-pressed="true"])': {
      backgroundColor: colors.rowHover,
      transition: motion.transitionTap,
    },
    '@media (min-width: 769px)': {
      '@media (pointer: coarse)': {
        height: layout.tableRowHeightCoarse,
      },
    },
    '@media (max-width: 768px)': {
      height: layout.mobileRowHeight,
    },
  },
  rowWrapperSelected: {
    borderLeftColor: colors.accentGold,
    backgroundColor: colors.selectionBg,
    '@media (hover: hover) and (pointer: fine)': {
      ':has([data-row="true"]:hover)': {
        backgroundColor: colors.selectionBg,
      },
    },
  },
  rowWrapperDragOver: {
    borderLeftColor: colors.accentGold,
    backgroundColor: colors.brandAccentSurface,
    '@media (hover: hover) and (pointer: fine)': {
      ':has([data-row="true"]:hover)': {
        backgroundColor: colors.brandAccentSurface,
      },
    },
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    height: '100%',
    display: 'grid',
    gridTemplateColumns: layout.tableRowGridColumns,
    alignItems: 'center',
    paddingLeft: '0px',
    paddingRight: spacing.space4,
    boxSizing: 'border-box',
    cursor: 'default',
    userSelect: 'none',
    fontSize: typography.fontSizeBody,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    backgroundColor: 'transparent',
    transition: motion.transitionFast,
    '@media (min-width: 1080px)': {
      '@media (pointer: coarse)': {
        gridTemplateColumns: layout.tableGridColumnsCoarse,
      },
    },
    '@media (min-width: 900px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          gridTemplateColumns: layout.tableGridColumnsCoarseCompact,
        },
      },
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 899px)': {
        '@media (pointer: coarse)': {
          gridTemplateColumns: layout.tableGridColumnsCoarseNarrow,
        },
      },
    },
    '@media (max-width: 768px)': {
      gridTemplateColumns: '36px minmax(0, 1fr) auto',
      paddingLeft: spacing.space2,
      paddingRight: spacing.space3,
    },
  },
  rowMainSearching: {
    gridTemplateColumns: '40px minmax(240px, 3fr) 160px 110px 156px 154px',
    '@media (min-width: 1080px)': {
      '@media (pointer: coarse)': {
        gridTemplateColumns: layout.tableGridColumnsCoarseSearching,
      },
    },
    '@media (min-width: 900px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          gridTemplateColumns: layout.tableGridColumnsCoarseCompactSearching,
        },
      },
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 899px)': {
        '@media (pointer: coarse)': {
          gridTemplateColumns: layout.tableGridColumnsCoarseNarrowSearching,
        },
      },
    },
    '@media (max-width: 768px)': {
      gridTemplateColumns: '36px minmax(0, 1fr) auto',
    },
  },
  rowCutMuted: {
    opacity: 0.5,
  },
  checkboxCell: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    height: '100%',
  },
  checkbox: {
    minWidth: '28px',
    minHeight: '28px',
    borderRadius: radius.compact,
    borderWidth: '0px',
    backgroundColor: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    padding: '0px',
    color: colors.primary,
    transition: motion.transitionFast,
    outline: 'none',
    boxSizing: 'border-box',
    flexShrink: 0,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surfaceAlt,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minWidth: '36px',
      minHeight: '36px',
    },
  },
  checkboxBox: {
    width: '16px',
    height: '16px',
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    backgroundColor: colors.surface,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    transition: motion.transitionFast,
    pointerEvents: 'none',
  },
  checkboxBoxChecked: {
    backgroundColor: colors.accentGold,
    borderColor: colors.accentGold,
    color: colors.accentGoldText,
  },
  nameCell: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    userSelect: 'none',
  },
  itemIcon: {
    width: '16px',
    height: '16px',
    flexShrink: 0,
    color: colors.secondaryText,
  },
  folderIcon: {
    color: colors.accentGold,
  },
  itemLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: '400',
    userSelect: 'none',
  },
  accountCell: {
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    height: '100%',
    paddingLeft: '2px',
    paddingRight: spacing.space6,
    overflow: 'hidden',
    '@media (min-width: 1080px)': {
      '@media (pointer: coarse)': {
        paddingRight: '10px',
      },
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          paddingLeft: 0,
          paddingRight: 0,
          justifyContent: 'center',
        },
      },
    },
    '@media (max-width: 768px)': {
      display: 'none',
    },
  },
  fullAccountContent: {
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          display: 'none',
        },
      },
    },
  },
  compactAccountContent: {
    display: 'none',
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          display: 'inline-flex',
        },
      },
    },
  },
  selectWrapper: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    width: '100%',
    minWidth: 0,
    maxWidth: '136px',
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          width: layout.tableRowActionSizeCoarse,
          height: layout.tableRowActionSizeCoarse,
          justifyContent: 'center',
          boxSizing: 'border-box',
          borderRadius: radius.compact,
          backgroundColor: colors.brandAccentSurface,
          ':focus-within': {
            outlineWidth: '2px',
            outlineStyle: 'solid',
            outlineColor: colors.focusRing,
            outlineOffset: '-2px',
          },
        },
      },
    },
  },
  selectChevron: {
    position: 'absolute',
    right: '7px',
    top: '50%',
    transform: 'translateY(-50%)',
    pointerEvents: 'none',
    color: colors.brandAccent,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          position: 'static',
          transform: 'none',
          width: '100%',
          height: '100%',
          boxSizing: 'border-box',
          borderRadius: radius.compact,
          borderWidth: '1px',
          borderStyle: 'solid',
          borderColor: colors.borderSubtle,
          gap: spacing.space1,
        },
      },
    },
  },
  accountSelect: {
    appearance: 'none',
    WebkitAppearance: 'none',
    MozAppearance: 'none',
    fontSize: typography.fontSizeBadge,
    fontFamily: typography.fontFamilyMono,
    height: '22px',
    lineHeight: '18px',
    paddingTop: '1px',
    paddingBottom: '1px',
    paddingLeft: spacing.space2,
    paddingRight: '22px',
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccentSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    color: colors.brandAccent,
    width: '100%',
    maxWidth: '136px',
    outline: 'none',
    cursor: 'pointer',
    boxSizing: 'border-box',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    transitionProperty: 'background-color, opacity',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        borderColor: colors.accentGold,
        backgroundColor: colors.surfaceAlt,
      },
    },
    ':focus': {
      borderColor: colors.focusRing,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    ':focus-visible': {
      borderColor: colors.focusRing,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          position: 'absolute',
          inset: 0,
          height: '100%',
          paddingLeft: 0,
          paddingRight: 0,
          fontSize: '16px',
          opacity: 0,
        },
      },
    },
  },
  accountSelectTransferring: {
    opacity: 0.5,
    cursor: 'wait',
    pointerEvents: 'none',
  },
  moveProgressChip: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space1,
    width: '100%',
    maxWidth: '136px',
    height: '22px',
    lineHeight: '18px',
    paddingTop: '1px',
    paddingBottom: '1px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccentSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    color: colors.brandAccent,
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeBadge,
    fontVariantNumeric: 'tabular-nums',
    boxSizing: 'border-box',
    overflow: 'hidden',
    cursor: 'pointer',
    outline: 'none',
    transitionProperty: 'background-color, border-color',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        borderColor: colors.brandAccent,
        backgroundColor: colors.surfaceAlt,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          width: layout.tableRowActionSizeCoarse,
          justifyContent: 'center',
          paddingLeft: 0,
          paddingRight: 0,
        },
      },
    },
  },
  moveProgressChipQueued: {
    backgroundColor: colors.surfaceAlt,
    color: colors.secondaryText,
  },
  moveProgressChipWarning: {
    backgroundColor: colors.warningSurface,
    borderColor: colors.warningBorder,
    color: colors.warning,
  },
  moveProgressChipDanger: {
    backgroundColor: colors.dangerSurface,
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
  },
  moveChipLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  moveChipCount: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  accountPill: {
    fontSize: typography.fontSizeBadge,
    fontFamily: typography.fontFamilyMono,
    display: 'inline-block',
    '@media (min-width: 769px)': {
      '@media (max-width: 1079px)': {
        '@media (pointer: coarse)': {
          display: 'none',
        },
      },
    },
    width: '100%',
    minWidth: 0,
    maxWidth: '136px',
    height: {
      default: '22px',
      '@media (pointer: coarse)': '36px',
    },
    lineHeight: {
      default: '18px',
      '@media (pointer: coarse)': '32px',
    },
    paddingTop: '1px',
    paddingBottom: '1px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccentSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    color: colors.brandAccent,
    boxSizing: 'border-box',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    verticalAlign: 'middle',
    cursor: 'default',
  },
  compactAccountPill: {
    width: layout.tableRowActionSizeCoarse,
    height: layout.tableRowActionSizeCoarse,
    boxSizing: 'border-box',
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    color: colors.secondaryText,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabularCell: {
    fontVariantNumeric: 'tabular-nums',
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    paddingRight: spacing.space2,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    '@media (max-width: 768px)': {
      display: 'none',
    },
    '@media (min-width: 769px)': {
      '@media (max-width: 899px)': {
        '@media (pointer: coarse)': {
          display: 'none',
        },
      },
    },
  },
  dateCell: {
    paddingRight: spacing.space4,
    '@media (min-width: 769px)': {
      '@media (pointer: coarse)': {
        paddingRight: spacing.space2,
      },
    },
  },
  actionsCell: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: spacing.space1,
    '@media (max-width: 768px)': {
      justifyContent: 'flex-end',
    },
  },
  rowBtn: {
    backgroundColor: 'transparent',
    borderWidth: '0px',
    cursor: 'pointer',
    minWidth: '26px',
    minHeight: '26px',
    padding: spacing.space1,
    color: colors.secondaryText,
    borderRadius: radius.compact,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    outline: 'none',
    boxSizing: 'border-box',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        color: colors.primaryText,
        backgroundColor: colors.surfaceAlt,
      },
    },
    ':active': {
      backgroundColor: colors.selectionBg,
      transition: motion.transitionTap,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    ':disabled': {
      opacity: 0.4,
      cursor: 'not-allowed',
      backgroundColor: 'transparent',
      color: colors.secondaryText,
    },
    '@media (pointer: coarse)': {
      minWidth: layout.tableRowActionSizeCoarse,
      minHeight: layout.tableRowActionSizeCoarse,
    },
  },
  rowBtnDanger: {
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        color: colors.danger,
        backgroundColor: colors.dangerSurface,
      },
    },
    ':disabled': {
      color: colors.secondaryText,
      backgroundColor: 'transparent',
    },
  },
  rowBtnCopied: {
    color: colors.success,
    backgroundColor: colors.successSurface,
  },
  actionIcon: {
    width: '14px',
    height: '14px',
  },
});
