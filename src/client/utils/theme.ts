export type EffectiveTheme = 'light' | 'dark';
export type ThemeChoice = 'auto' | 'light' | 'dark';

export const THEME_STORAGE_KEY = __DEMO_MODE__ ? 'tsubasa-demo-theme-choice' : 'tsubasa-theme-choice';
export const EMBEDDED_THEME_STORAGE_KEY = 'tsubasa-demo-embedded-theme';

export function isEmbeddedDemo(): boolean {
  return __DEMO_MODE__ && typeof window !== 'undefined' && window.parent !== window;
}

export function parseThemeChoice(value: string | null | undefined): ThemeChoice {
  return value === 'light' || value === 'dark' || value === 'auto' ? value : 'auto';
}

export function readThemeChoice(): ThemeChoice {
  if (typeof window === 'undefined') return 'auto';
  try {
    const desktopChoice = window.tsubasaDesktop?.getThemeChoice?.();
    if (desktopChoice === 'light' || desktopChoice === 'dark' || desktopChoice === 'auto') {
      return desktopChoice;
    }
  } catch {
  }
  try {
    const embedded = isEmbeddedDemo() ? window.localStorage.getItem(EMBEDDED_THEME_STORAGE_KEY) : null;
    return parseThemeChoice(embedded ?? window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
  }
  return 'auto';
}

export function saveThemeChoice(choice: ThemeChoice): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, choice);
    if (__DEMO_MODE__) window.localStorage.removeItem(EMBEDDED_THEME_STORAGE_KEY);
  } catch {
  }
}

export function resolveEffectiveTheme(choice: ThemeChoice): EffectiveTheme {
  if (choice === 'light' || choice === 'dark') {
    return choice;
  }
  if (typeof window === 'undefined') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function readInitialTheme(): EffectiveTheme {
  if (typeof window === 'undefined') return 'dark';
  return resolveEffectiveTheme(readThemeChoice());
}

export function applyDocumentTheme(theme: EffectiveTheme): void {
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.style.backgroundColor = theme === 'dark' ? '#12211d' : '#f7faf5';
  document.documentElement.style.color = theme === 'dark' ? '#e5f2eb' : '#111d18';
  if (theme === 'dark') {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }
}
