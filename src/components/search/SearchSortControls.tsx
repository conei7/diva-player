import { useSearchStore, type ExtendedSortRule } from '../../stores/searchStore';
import { useTranslateSourceText } from '../../i18n';
import IconButton from '../ui/IconButton';
import { ArrowDownwardIcon, ArrowUpwardIcon, ChevronDownIcon, RefreshIcon, SortIcon } from '../ui/icons';
import { cx } from '../ui/overlay';

/**
 * Sort order of the search results: a native select styled as a tonal pill (#sort-select) and the
 * ascending / descending toggle (#sort-order-toggle; "reshuffle" for the random order).
 */
export default function SearchSortControls({ compact = false }: { compact?: boolean }) {
  const t = useTranslateSourceText();
  const sort = useSearchStore(state => state.sort);
  const sortOrder = useSearchStore(state => state.sortOrder);
  const setSort = useSearchStore(state => state.setSort);
  const setSortOrder = useSearchStore(state => state.setSortOrder);
  const search = useSearchStore(state => state.search);
  const orderLabel = sort === 'Random'
    ? t('並べ直す')
    : sortOrder === 'desc' ? t('昇順にする') : t('降順にする');
  const sortOptions: { value: ExtendedSortRule; label: string }[] = [
    { value: 'FavoritedTimes', label: t('人気順') },
    { value: 'RatingScore', label: t('評価順') },
    { value: 'TotalViews', label: t('再生数順') },
    { value: 'YoutubeViews', label: t('YouTube再生数順') },
    { value: 'NicoViews', label: t('ニコニコ再生数順') },
    { value: 'PublishDate', label: t('公開日順') },
    { value: 'AdditionDate', label: t('VocaDB登録日順') },
    { value: 'Name', label: t('曲名順') },
    { value: 'Random', label: t('ランダム') },
  ];

  return (
    <div className={cx('flex items-center gap-1', compact ? 'min-w-0 flex-1' : 'shrink-0')}>
      <label htmlFor="sort-select" className="sr-only">{t('並べ替え')}</label>
      <div
        className={cx(
          'relative flex h-9 items-center rounded-full bg-yt-tonal text-yt-text transition-colors duration-150 hover:bg-yt-tonal-hover focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-yt-focus max-sm:h-10',
          compact && 'min-w-0 flex-1',
        )}
      >
        {!compact && (
          <span aria-hidden="true" className="pointer-events-none absolute left-3 flex text-yt-text">
            <SortIcon size={20} />
          </span>
        )}
        <select
          id="sort-select"
          value={sort}
          onChange={(event) => {
            setSort(event.target.value as ExtendedSortRule);
            void search();
          }}
          className={cx(
            'h-full cursor-pointer appearance-none rounded-full bg-transparent pr-9 text-sm leading-5 font-medium text-yt-text outline-none',
            compact ? 'w-full min-w-0 truncate pl-4' : 'pl-10',
          )}
        >
          {sortOptions.map(option => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <span aria-hidden="true" className="pointer-events-none absolute right-3 flex text-yt-text">
          <ChevronDownIcon size={20} />
        </span>
      </div>
      <IconButton
        id="sort-order-toggle"
        label={orderLabel}
        icon={sort === 'Random' ? <RefreshIcon /> : sortOrder === 'desc' ? <ArrowDownwardIcon /> : <ArrowUpwardIcon />}
        onClick={() => {
          if (sort === 'Random') setSort('Random');
          else setSortOrder(sortOrder === 'desc' ? 'asc' : 'desc');
          void search();
        }}
      />
    </div>
  );
}
