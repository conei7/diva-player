/**
 * SongListRow of the music layout: one short row with square artwork, title and artist, then the play
 * counts, date and length in columns when the list is wide enough. Loaded with the music frame
 * (MusicShell), so the standard layout never downloads it. SongListRow resolves the link, the clicks
 * and the leading / overlay slots.
 */
import type { MouseEvent, ReactNode, Ref } from 'react';
import { Link } from 'react-router';
import type { Song } from '../../types/vocadb';
import { useNow } from '../../hooks/useNow';
import { useLanguageStore } from '../../stores/languageStore';
import { formatSongRelativeDate } from '../../utils/relativeDate';
import { formatArtistLine } from '../../utils/songMeta';
import ViewCounts from '../ui/ViewCounts';
import { VolumeBarsIcon } from '../ui/icons';
import { cx } from '../ui/overlay';
import { hasViewCounts } from '../ui/songMetaParts';
import { formatTrackDuration } from './playlist/trackTable';
import SquareArt from './SquareArt';

export interface MusicSongRowProps {
  song: Song;
  title: ReactNode;
  to: string;
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
  onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => void;
  leading?: ReactNode;
  /** Takes the place of the release date (wide) or of the play counts (narrow). */
  note?: ReactNode;
  badges?: ReactNode;
  overlay?: ReactNode;
  trailing?: ReactNode;
  active: boolean;
  highlighted: boolean;
  selecting: boolean;
  selected: boolean;
  /** Keeps text click-through to the row link while links and buttons in it stay clickable. */
  clickThrough: string;
  className?: string;
  testId?: string;
  rowRef?: Ref<HTMLDivElement>;
}

export default function MusicSongRow({
  song,
  title,
  to,
  onClick,
  onAuxClick,
  leading,
  note,
  badges,
  overlay,
  trailing,
  active,
  highlighted,
  selecting,
  selected,
  clickThrough,
  className,
  testId,
  rowRef,
}: MusicSongRowProps) {
  const language = useLanguageStore(state => state.language);
  const now = useNow();
  const counts = hasViewCounts(song) ? <ViewCounts song={song} plain /> : null;
  const narrowNote = note ?? counts;

  return (
    // The columns follow the width of the row itself (song page column, panel, full list).
    <div
      ref={rowRef}
      data-testid={testId}
      data-music-song-row=""
      data-now-playing={active ? 'true' : undefined}
      data-selected={selecting && selected ? 'true' : undefined}
      className={cx(
        'group @container relative rounded-[4px] transition-colors duration-150',
        highlighted ? 'bg-yt-tonal' : 'hover:bg-yt-tonal',
        selecting && 'select-none',
        className,
      )}
    >
      <div className="flex min-h-14 items-center gap-3 px-2 max-sm:min-h-16">
        {leading && <div className="relative z-[1] flex shrink-0 items-center">{leading}</div>}
        <SquareArt song={song} className={cx('size-11 max-sm:size-[52px]', overlay ? 'pointer-events-none z-[1]' : null)}>
          {active && (
            <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center bg-black/50 text-white">
              <VolumeBarsIcon size={20} />
            </span>
          )}
          {overlay && (
            <div className="absolute inset-0 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100">
              {overlay}
            </div>
          )}
        </SquareArt>

        {/* Narrow: the badges follow the title. Wide: they stand in a column of their own. */}
        <div className="min-w-0 flex-1 items-center gap-x-2 @min-[34rem]:grid @min-[34rem]:grid-cols-[minmax(0,1fr)_auto]">
          <div className="flex min-w-0 items-center gap-2 @min-[34rem]:contents">
            <h3 className={cx('m-0 min-w-0 truncate text-[15px] font-medium leading-[22px]', active ? 'text-brand' : 'text-yt-text')}>
              <Link
                to={to}
                onClick={onClick}
                onAuxClick={onAuxClick}
                aria-current={active ? 'true' : undefined}
                title={typeof title === 'string' ? title : undefined}
                className="text-inherit no-underline after:absolute after:inset-0 after:rounded-[4px] after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-yt-focus"
              >
                {title}
              </Link>
            </h3>
            {badges && (
              <div className={cx('flex max-w-1/2 shrink-0 items-center gap-1 overflow-hidden whitespace-nowrap text-xs leading-[18px] text-yt-text-secondary @min-[34rem]:col-start-2 @min-[34rem]:row-span-2 @min-[34rem]:row-start-1 @min-[34rem]:max-w-none', clickThrough)}>
                {badges}
              </div>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-2.5 text-[13px] leading-[18px] text-yt-text-secondary @min-[34rem]:col-start-1 @min-[34rem]:row-start-2">
            <span className="min-w-0 truncate">{formatArtistLine(song, { withVocalists: true })}</span>
            {narrowNote && <span className="shrink-0 text-xs leading-[18px] @min-[34rem]:hidden">{narrowNote}</span>}
          </div>
        </div>

        <span className="hidden w-36 shrink-0 justify-end text-[13px] text-yt-text-secondary @min-[34rem]:flex">{counts}</span>
        <span className={cx('hidden w-24 shrink-0 truncate text-right text-[13px] text-yt-text-secondary', note ? '@min-[34rem]:block' : '@min-[44rem]:block')}>
          {note ?? formatSongRelativeDate(song, now, language)}
        </span>
        <span className="w-10 shrink-0 text-right text-[13px] text-yt-text-secondary tabular-nums max-sm:hidden">
          {formatTrackDuration(song)}
        </span>
        {trailing && <div className="relative z-[1] flex shrink-0">{trailing}</div>}
      </div>
    </div>
  );
}
