import { useEffect } from 'react';
import { useTranslateSourceText } from '../../i18n';
import {
  formatUncheckedReleaseCount, startUncheckedReleaseCount, useUncheckedReleaseCountStore,
} from '../../stores/uncheckedReleaseCountStore';
import { cx } from '../ui/overlay';

/**
 * The number of unchecked followed releases next to フォロー中 / 新曲. Hidden at 0. `dot` is the
 * small mark on the bottom nav's Menu button, where フォロー中 sits inside the drawer.
 */
export default function UncheckedReleaseBadge({ variant = 'pill', className }: {
  variant?: 'pill' | 'dot';
  className?: string;
}) {
  const t = useTranslateSourceText();
  const count = useUncheckedReleaseCountStore(state => state.count);
  const more = useUncheckedReleaseCountStore(state => state.more);
  useEffect(() => startUncheckedReleaseCount(), []);
  if (count === 0) return null;
  const text = formatUncheckedReleaseCount({ count, more });
  const label = t('未確認の新曲 {count}曲', { count: text });
  if (variant === 'dot') {
    return (
      <span data-testid="unchecked-release-badge" className={cx('block size-2 rounded-full bg-yt-danger', className)}>
        <span className="sr-only">{label}</span>
      </span>
    );
  }
  return (
    <span
      data-testid="unchecked-release-badge"
      className={cx('inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-yt-danger px-1 text-[11px] font-medium leading-none text-yt-bg tabular-nums', className)}
    >
      <span aria-hidden="true">{text}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
