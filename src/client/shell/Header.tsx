import React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../tokens.stylex.js';
import { IconMenu, IconSearch, IconClose, IconMonitor, IconSun, IconMoon, IconGitHub, IconExternalLink, IconRefreshCw } from '../primitives/Icons.js';
import type { EffectiveTheme, ThemeChoice } from '../utils/theme.js';
import { useMediaQuery } from '../hooks/useBeforeUnload.js';
import { useTapActivation } from '../hooks/useTapActivation.js';
import { DEMO_EXTERNAL_LABEL, GITHUB_REPO_URL, getDemoExternalUrl, isEmbeddedDemo } from '../utils/demoLink.js';

interface HeaderProps {
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onSearchCommit?: () => void;
  onSearchClear?: () => void;
  theme: ThemeChoice;
  effectiveTheme?: EffectiveTheme;
  onThemeChange: (theme: ThemeChoice) => void;
  onToggleMobileMenu?: () => void;
  isMobileMenuOpen?: boolean;
  mobileMenuControlsId?: string;
  onResetDemo?: () => void;
  isResettingDemo?: boolean;
}

export const headerLayout = stylex.create({
  header: {
    height: layout.headerHeight,
    backgroundColor: colors.surface,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    alignItems: 'center',
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    boxSizing: 'border-box',
    gap: spacing.space4,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      height: 'auto',
      minHeight: layout.headerHeight,
      flexWrap: 'wrap',
      paddingTop: spacing.space2,
      paddingBottom: spacing.space2,
      paddingLeft: spacing.space4,
      paddingRight: spacing.space4,
      gap: spacing.space2,
    },
  },
  headerContent: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space4,
    flex: '1 1 72px',
    minWidth: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
      justifyContent: 'center',
      gap: spacing.space2,
    },
  },
  mobileMenuBtn: {
    display: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    flexShrink: 0,
    padding: spacing.space2,
    color: colors.primaryText,
    '@media (max-width: 768px)': {
      display: 'inline-flex',
    },
    '@media (pointer: coarse)': {
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  searchContainer: {
    display: 'flex',
    alignItems: 'center',
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.button,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space3,
    height: layout.searchHeight,
    flex: 1,
    minWidth: '72px',
    maxWidth: layout.searchMaxWidth,
    boxSizing: 'border-box',
    '@media (max-width: 768px)': {
      marginRight: 'auto',
      paddingLeft: spacing.space3,
      paddingRight: spacing.space2,
    },
  },
  searchIcon: {
    width: '14px',
    height: '14px',
    color: colors.secondaryText,
    marginRight: spacing.space2,
    flexShrink: 0,
  },
  rightGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space4,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
      maxWidth: '100%',
      justifyContent: 'center',
      gap: spacing.space2,
    },
  },
  themeSelector: {
    display: 'inline-flex',
    alignItems: 'center',
    height: '28px',
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.button,
    padding: spacing.space1,
    gap: spacing.space1,
    boxSizing: 'border-box',
    '@media (pointer: coarse)': {
      height: 'auto',
    },
    '@media (max-width: 768px)': {
      display: 'none',
    },
  },
});

const styles = stylex.create({
  header: {
    zIndex: 10,
    contain: 'layout style paint',
  },
  mobileMenuBtn: {
    backgroundColor: 'transparent',
    borderWidth: '0px',
    cursor: 'pointer',
    borderRadius: radius.compact,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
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
      outlineOffset: '2px',
    },
  },
  searchContainer: {
    transition: motion.transitionFast,
    ':focus-within': {
      borderColor: colors.accentGold,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  searchInput: {
    backgroundColor: 'transparent',
    borderWidth: '0px',
    outline: 'none',
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    flex: 1,
    width: '100%',
    height: '100%',
    minWidth: 0,
    padding: '0',
    '::placeholder': {
      color: colors.dimText,
    },
    '@media (pointer: coarse)': {
      fontSize: '16px',
    },
  },
  clearBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
    borderWidth: '0px',
    cursor: 'pointer',
    color: colors.secondaryText,
    padding: spacing.space1,
    borderRadius: radius.compact,
    fontSize: '12px',
    lineHeight: '1',
    outline: 'none',
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        color: colors.primaryText,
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
  themeBtn: {
    backgroundColor: 'transparent',
    borderWidth: '0px',
    borderRadius: radius.compact,
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: '500',
    height: '22px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        color: colors.primaryText,
        backgroundColor: colors.surface,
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
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
  },
  themeBtnActive: {
    backgroundColor: colors.surfaceElevated,
    color: colors.primaryText,
    cursor: 'pointer',
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surfaceElevated,
        color: colors.primaryText,
      },
    },
  },
  narrowThemeBtn: {
    display: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: '0px',
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    color: colors.secondaryText,
    cursor: 'pointer',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (max-width: 768px)': {
      display: 'inline-flex',
    },
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surface,
        color: colors.primaryText,
        borderColor: colors.border,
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
      outlineOffset: '2px',
    },
    '@media (pointer: coarse)': {
      minWidth: '36px',
      minHeight: '36px',
    },
  },
  iconSvg: {
    width: '13px',
    height: '13px',
  },
  githubLink: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    height: '28px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: '500',
    textDecoration: 'none',
    whiteSpace: 'nowrap',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surface,
        color: colors.primaryText,
        borderColor: colors.border,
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
      outlineOffset: '2px',
    },
    '@media (max-width: 768px)': {
      width: '28px',
      paddingLeft: '0px',
      paddingRight: '0px',
    },
    '@media (pointer: coarse)': {
      minWidth: '36px',
      minHeight: '36px',
    },
  },
  githubText: {
    '@media (max-width: 768px)': {
      display: 'none',
    },
  },
  resetDemoBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    height: '28px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: '500',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surface,
        color: colors.primaryText,
        borderColor: colors.border,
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
      outlineOffset: '2px',
    },
    ':disabled': {
      opacity: 0.6,
      cursor: 'not-allowed',
    },
    '@media (max-width: 768px)': {
      width: '28px',
      paddingLeft: '0px',
      paddingRight: '0px',
    },
    '@media (pointer: coarse)': {
      minWidth: '36px',
      minHeight: '36px',
    },
  },
});

export function Header({
  searchQuery,
  onSearchChange,
  onSearchCommit,
  onSearchClear,
  theme,
  effectiveTheme,
  onThemeChange,
  onToggleMobileMenu,
  isMobileMenuOpen = false,
  mobileMenuControlsId = 'mobile-sidebar-dialog',
  onResetDemo,
  isResettingDemo = false,
}: HeaderProps) {
  const isGitHubIconOnly = useMediaQuery('(max-width: 768px)');
  const showExternalDemoLink = isEmbeddedDemo();
  const bindTap = useTapActivation();
  const resolvedTheme: EffectiveTheme = effectiveTheme ?? (theme === 'auto' ? 'dark' : theme);
  const nextTheme: EffectiveTheme = resolvedTheme === 'dark' ? 'light' : 'dark';
  const narrowThemeLabel = resolvedTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';

  return (
    <header {...stylex.props(headerLayout.header, styles.header)}>
      {onToggleMobileMenu && (
        <button
          type="button"
          {...stylex.props(headerLayout.mobileMenuBtn, styles.mobileMenuBtn)}
          {...bindTap(onToggleMobileMenu)}
          aria-label="Toggle navigation drawer"
          aria-expanded={isMobileMenuOpen}
          aria-controls={mobileMenuControlsId}
          title="Menu"
        >
          <IconMenu {...stylex.props(styles.iconSvg)} />
        </button>
      )}

      <div {...stylex.props(headerLayout.headerContent)}>
        <div {...stylex.props(headerLayout.searchContainer, styles.searchContainer)}>
          <IconSearch {...stylex.props(headerLayout.searchIcon)} />
          <input
            type="text"
            placeholder="Search pooled files and directories..."
            aria-label="Search pooled files and directories"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                onSearchCommit?.();
              } else if (e.key === 'Escape' && searchQuery) {
                e.preventDefault();
                e.stopPropagation();
                if (onSearchClear) {
                  onSearchClear();
                } else {
                  onSearchChange('');
                }
              }
            }}
            {...stylex.props(styles.searchInput)}
          />
          {searchQuery && (
            <button
              type="button"
              {...stylex.props(styles.clearBtn)}
              onClick={() => (onSearchClear ? onSearchClear() : onSearchChange(''))}
              aria-label="Clear search"
              title="Clear search"
            >
              <IconClose size={12} />
            </button>
          )}
        </div>

        <div {...stylex.props(headerLayout.rightGroup)}>
          <div {...stylex.props(headerLayout.themeSelector)} role="group" aria-label="Theme mode">
            <button
              type="button"
              {...stylex.props(styles.themeBtn, theme === 'auto' && styles.themeBtnActive)}
              {...bindTap(() => onThemeChange('auto'), { pressInOnly: true })}
              aria-label="Auto mode"
              aria-pressed={theme === 'auto'}
            >
              <IconMonitor {...stylex.props(styles.iconSvg)} />
              Auto
            </button>

            <button
              type="button"
              {...stylex.props(styles.themeBtn, theme === 'light' && styles.themeBtnActive)}
              {...bindTap(() => onThemeChange('light'), { pressInOnly: true })}
              aria-label="Light mode"
              aria-pressed={theme === 'light'}
            >
              <IconSun {...stylex.props(styles.iconSvg)} />
              Light
            </button>

            <button
              type="button"
              {...stylex.props(styles.themeBtn, theme === 'dark' && styles.themeBtnActive)}
              {...bindTap(() => onThemeChange('dark'), { pressInOnly: true })}
              aria-label="Dark mode"
              aria-pressed={theme === 'dark'}
            >
              <IconMoon {...stylex.props(styles.iconSvg)} />
              Dark
            </button>
          </div>

          <button
            type="button"
            {...stylex.props(styles.narrowThemeBtn)}
            {...bindTap(() => onThemeChange(nextTheme))}
            aria-label={narrowThemeLabel}
            title={narrowThemeLabel}
          >
            {resolvedTheme === 'dark' ? (
              <IconSun {...stylex.props(styles.iconSvg)} />
            ) : (
              <IconMoon {...stylex.props(styles.iconSvg)} />
            )}
          </button>

          {showExternalDemoLink ? (
            <a
              href={getDemoExternalUrl()}
              target="_blank"
              rel="noopener noreferrer"
              {...stylex.props(styles.githubLink)}
              aria-label="Open full demo in new tab"
              title={isGitHubIconOnly ? DEMO_EXTERNAL_LABEL : undefined}
            >
              <IconExternalLink size={13} />
              <span {...stylex.props(styles.githubText)}>{DEMO_EXTERNAL_LABEL}</span>
            </a>
          ) : (
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              {...stylex.props(styles.githubLink)}
              aria-label="GitHub repository"
              title={isGitHubIconOnly ? 'GitHub' : undefined}
            >
              <IconGitHub size={14} />
              <span {...stylex.props(styles.githubText)}>GitHub</span>
            </a>
          )}

          {__DEMO_MODE__ && onResetDemo && (
            <button
              type="button"
              {...stylex.props(styles.resetDemoBtn)}
              {...bindTap(onResetDemo)}
              disabled={isResettingDemo}
              aria-label={isResettingDemo ? 'Resetting demo' : 'Reset demo'}
              title={isGitHubIconOnly ? (isResettingDemo ? 'Resetting...' : 'Reset demo') : undefined}
            >
              <IconRefreshCw size={13} />
              <span {...stylex.props(styles.githubText)}>
                {isResettingDemo ? 'Resetting...' : 'Reset demo'}
              </span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
