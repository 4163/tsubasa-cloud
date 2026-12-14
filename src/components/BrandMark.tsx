import * as stylex from '@stylexjs/stylex';
import { siteUrl } from '../url';

const BRAND_CIRCLE_GOLD = '#deb76c';

const styles = stylex.create({
  root: {
    position: 'relative',
    display: 'block',
    flexShrink: 0,
    aspectRatio: '822 / 884',
  },
  circle: {
    position: 'absolute',
    left: 0,
    top: '7.0136%',
    width: '100%',
    height: '92.9864%',
    borderRadius: '50%',
    backgroundColor: BRAND_CIRCLE_GOLD,
  },
  art: {
    position: 'relative',
    display: 'block',
    width: '100%',
    height: '100%',
  },
});

type BrandMarkProps = {
  alt?: string;
  xstyle?: stylex.StyleXStyles;
};

export function BrandMark({ alt = '', xstyle }: BrandMarkProps) {
  return (
    <span {...stylex.props(styles.root, xstyle)}>
      <span aria-hidden="true" {...stylex.props(styles.circle)} />
      <img src={siteUrl('/assets/svg-r44.svg')} alt={alt} width={822} height={884} {...stylex.props(styles.art)} />
    </span>
  );
}
