import * as stylex from '@stylexjs/stylex';

export interface ThemeRootColors {
  readonly canvasHome: string;
  readonly canvasPolicy: string;
  readonly surface: string;
  readonly primaryText: string;
}

export const themeRootColors: Readonly<Record<'light' | 'dark', ThemeRootColors>> = {
  light: {
    canvasHome: '#cedcd3',
    canvasPolicy: '#f2f6f2',
    surface: '#f7faf5',
    primaryText: '#111d18',
  },
  dark: {
    canvasHome: '#294138',
    canvasPolicy: '#142520',
    surface: '#12211d',
    primaryText: '#e5f2eb',
  },
};

export const colors = stylex.defineVars({
  canvasHome: themeRootColors.light.canvasHome,
  canvasPolicy: themeRootColors.light.canvasPolicy,
  surface: themeRootColors.light.surface,
  surfaceAlt: '#e4ede7',

  primaryText: themeRootColors.light.primaryText,
  headingText: '#111d18',
  textBlack: '#000000',
  secondaryText: '#2d453b',

  brandAccent: '#135349',
  brandAccentDeep: '#0c433a',
  brandAccentHover: '#0d7362',
  brandAccentText: '#ffffff',
  brandAccentSurface: '#e1efe9',
  selectionBg: '#dcebe2',
  focusRing: '#deb76c',

  border: '#8ea194',
  borderSubtle: '#c2d1c7',
});

export const darkColors = stylex.createTheme(colors, {
  canvasHome: themeRootColors.dark.canvasHome,
  canvasPolicy: themeRootColors.dark.canvasPolicy,
  surface: themeRootColors.dark.surface,
  surfaceAlt: '#162d26',

  primaryText: themeRootColors.dark.primaryText,
  headingText: '#e5f2eb',
  textBlack: '#000000',
  secondaryText: '#a6c2b5',

  brandAccent: '#35c4a8',
  brandAccentDeep: '#35c4a8',
  brandAccentHover: '#55dcc0',
  brandAccentText: '#111d18',
  brandAccentSurface: '#0d2721',
  selectionBg: '#1b3b32',
  focusRing: '#d4a13c',

  border: '#456659',
  borderSubtle: '#294138',
});

export const spacing = stylex.defineVars({
  space2: '4px',
  space4: '8px',
  space5: '12px',
  space6: '16px',
  space7: '20px',
  space8: '24px',
});

export const radius = stylex.defineVars({
  compact: '4px',
  button: '8px',
  card: '8px',
  pill: '9999px',
});

export const layout = stylex.defineVars({
  headerHeight: '56px',
});

export const typography = stylex.defineVars({
  fontFamilyBrand: '"Pixelify Sans", monospace',
  fontFamilyBody: '"Montserrat", system-ui, -apple-system, sans-serif',
  fontFamilyMono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
});

export const motion = stylex.defineVars({
  transitionFast:
    'background-color 150ms ease-out, border-color 150ms ease-out, color 150ms ease-out, opacity 150ms ease-out, transform 150ms ease-out, width 150ms ease-out, filter 150ms ease-out',
  transitionTap:
    'background-color 100ms ease, border-color 100ms ease, color 100ms ease, opacity 100ms ease, transform 100ms ease, filter 100ms ease',
});
