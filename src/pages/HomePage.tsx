import * as stylex from '@stylexjs/stylex';
import { colors, motion, radius, spacing, typography } from '../tokens.stylex';
import { DemoWindow } from '../components/DemoWindow';
import { useSiteTheme } from '../theme';
import { siteUrl } from '../url';

const styles = stylex.create({
  page: {
    boxSizing: 'border-box',
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '48px',
    paddingTop: '40px',
    paddingBottom: '64px',
    paddingInline: spacing.space6,
    '@media (max-width: 768px)': {
      gap: '32px',
      paddingTop: '28px',
      paddingBottom: '48px',
    },
  },
  heroContent: {
    width: '100%',
    maxWidth: '838px',
    marginInline: 'auto',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    textAlign: 'center',
    gap: spacing.space7,
  },
  bannerFrame: {
    width: '100%',
    maxWidth: '838px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    borderRadius: radius.card,
    overflow: 'hidden',
    backgroundColor: colors.surface,
  },
  bannerImg: {
    display: 'block',
    width: '100%',
    height: 'auto',
  },
  heroTitle: {
    margin: 0,
    fontFamily: typography.fontFamilyBrand,
    fontSize: '40px',
    fontWeight: '600',
    lineHeight: '1.15',
    letterSpacing: '0.02em',
    color: colors.headingText,
    '@media (max-width: 768px)': {
      fontSize: '30px',
    },
  },
  heroCopy: {
    margin: 0,
    maxWidth: '620px',
    fontSize: '15px',
    lineHeight: '1.65',
    color: colors.primaryText,
  },
  heroCopyLight: {
    backgroundImage: `linear-gradient(to bottom, ${colors.primaryText}, ${colors.textBlack})`,
    backgroundClip: 'text',
    WebkitBackgroundClip: 'text',
    WebkitTextFillColor: 'transparent',
  },
  ctaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.space5,
  },
  primaryLink: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '40px',
    paddingInline: spacing.space7,
    borderRadius: radius.button,
    backgroundColor: colors.brandAccent,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': { backgroundColor: colors.brandAccentHover },
    },
    color: colors.brandAccentText,
    fontSize: '14px',
    fontWeight: '600',
    textDecoration: 'none',
    transition: motion.transitionFast,
    outlineOffset: '2px',
    outline: {
      default: 'none',
      ':focus-visible': `2px solid ${colors.focusRing}`,
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  previewSection: {
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: spacing.space6,
  },
  previewTitle: {
    margin: 0,
    fontFamily: typography.fontFamilyBrand,
    fontSize: '26px',
    fontWeight: '600',
    lineHeight: '1.2',
    letterSpacing: '0.02em',
    color: colors.primaryText,
    textAlign: 'center',
    '@media (max-width: 768px)': {
      fontSize: '22px',
    },
  },
  previewTitleLight: {
    color: colors.textBlack,
  },
});

export function HomePage() {
  const { isDark } = useSiteTheme();
  const bannerFrameProps = stylex.props(styles.bannerFrame);

  return (
    <div {...stylex.props(styles.page)}>
      <section {...stylex.props(styles.heroContent)}>
        <div
          {...bannerFrameProps}
          className={[bannerFrameProps.className, 'grain-masked'].filter(Boolean).join(' ')}
        >
          <picture>
            <source srcSet={siteUrl('/assets/banner-mono.webp')} type="image/webp" />
            <img
              src={siteUrl('/assets/banner-mono.png')}
              alt="Tsubasa~ Cloud illustration"
              width={1600}
              height={383}
              fetchPriority="high"
              {...stylex.props(styles.bannerImg)}
            />
          </picture>
        </div>

        <h1 {...stylex.props(styles.heroTitle)}>Tsubasa~ Cloud</h1>

        <p {...stylex.props(styles.heroCopy, !isDark && styles.heroCopyLight)}>
          Tsubasa~ Cloud is a local file manager that combines personal Google Drive accounts into
          storage pools on your computer. Each pool syncs its folder structure with Google Drive so
          your files stay intact and browsable on drive.google.com. Run the Windows desktop app,
          open it locally in your browser, or use the CLI.
        </p>

        <div {...stylex.props(styles.ctaRow)}>
          <a
            href="https://github.com/4163/tsubasa-cloud/releases"
            target="_blank"
            rel="noreferrer"
            {...stylex.props(styles.primaryLink)}
          >
            Download
          </a>
        </div>
      </section>

      <section {...stylex.props(styles.previewSection)} aria-labelledby="workspace-playground-heading">
        <h2
          id="workspace-playground-heading"
          {...stylex.props(styles.previewTitle, !isDark && styles.previewTitleLight)}
        >
          Workspace Playground
        </h2>
        <DemoWindow />
      </section>
    </div>
  );
}
