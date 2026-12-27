import * as stylex from '@stylexjs/stylex';
import { colors, radius, spacing } from '../../tokens.stylex.js';
import { IconChevronDown, IconFile } from '../../primitives/Icons.js';

const PLACEHOLDER_WIDTHS = [
  { name: '76%', path: '88%', size: '52px', account: '106px' },
  { name: '62%', path: '74%', size: '46px', account: '92px' },
  { name: '84%', path: '92%', size: '58px', account: '118px' },
  { name: '68%', path: '82%', size: '50px', account: '100px' },
  { name: '80%', path: '90%', size: '56px', account: '112px' },
  { name: '58%', path: '72%', size: '44px', account: '88px' },
  { name: '72%', path: '86%', size: '54px', account: '104px' },
  { name: '66%', path: '78%', size: '48px', account: '96px' },
] as const;

const styles = stylex.create({
  tray: {
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    flexShrink: 0,
    backgroundColor: colors.surface,
  },
  ghost: {
    position: 'relative',
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderRadius: radius.none,
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    filter: 'blur(1.5px)',
    opacity: 0.65,
    pointerEvents: 'none',
    userSelect: 'none',
  },
  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.space3,
  },
  info: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: spacing.space4,
    minWidth: 0,
    flex: 1,
  },
  icon: {
    color: colors.brandAccent,
    flexShrink: 0,
    marginTop: spacing.space1,
  },
  title: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    flex: 1,
    gap: spacing.space1,
  },
  nameLine: {
    height: '18px',
    display: 'flex',
    alignItems: 'center',
  },
  pathLine: {
    height: spacing.space5,
    display: 'flex',
    alignItems: 'center',
  },
  bar: {
    height: '11px',
    borderRadius: radius.compact,
    backgroundColor: colors.borderSubtle,
  },
  smallBar: { height: spacing.space4 },
  size: {
    height: '18px',
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
  },
  selector: {
    position: 'relative',
    alignSelf: 'flex-start',
    display: 'inline-flex',
    alignItems: 'center',
    minWidth: 0,
    maxWidth: '180px',
    height: '22px',
    paddingTop: '1px',
    paddingBottom: '1px',
    paddingLeft: spacing.space2,
    paddingRight: '22px',
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccentSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    boxSizing: 'border-box',
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
  },
  chevron: {
    position: 'absolute',
    right: '7px',
    top: '50%',
    transform: 'translateY(-50%)',
    color: colors.brandAccent,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  width: (width: string) => ({ width }),
  status: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
});

export function UploadDropTray({ count, isExtracting }: {
  count: number | null;
  isExtracting: boolean;
}) {
  const status = isExtracting ? 'Reading dropped items' : count === null ? 'Drop items to add to upload' :
    count + (count === 1 ? ' item ready to add to upload' : ' items ready to add to upload');
  return (
    <div data-upload-ghost-tray="true" {...stylex.props(styles.tray)}>
      <span role="status" aria-live="polite" {...stylex.props(styles.status)}>{status}</span>
      {PLACEHOLDER_WIDTHS.slice(0, Math.min(count ?? 1, 8)).map((widths, index) => (
        <div key={index} data-upload-ghost-card="true" aria-hidden="true" inert {...stylex.props(styles.ghost)}>
          <div {...stylex.props(styles.header)}>
            <div {...stylex.props(styles.info)}>
              <IconFile size={16} {...stylex.props(styles.icon)} />
              <div {...stylex.props(styles.title)}>
                <div {...stylex.props(styles.nameLine)}>
                  <div {...stylex.props(styles.bar, styles.width(widths.name))} />
                </div>
                <div {...stylex.props(styles.pathLine)}>
                  <div {...stylex.props(styles.bar, styles.smallBar, styles.width(widths.path))} />
                </div>
              </div>
            </div>
            <div {...stylex.props(styles.size)}>
              <div {...stylex.props(styles.bar, styles.smallBar, styles.width(widths.size))} />
            </div>
          </div>
          <div {...stylex.props(styles.selector)}>
            <div {...stylex.props(styles.bar, styles.smallBar, styles.width(widths.account))} />
            <span {...stylex.props(styles.chevron)}><IconChevronDown size={10} /></span>
          </div>
        </div>
      ))}
    </div>
  );
}
