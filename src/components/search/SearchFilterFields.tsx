import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { getAdvancedRangeLimits, type AdvancedRangeError, type AdvancedRangeKey } from '../../search/searchModel';
import { useTranslateSourceText } from '../../i18n';
import { useLanguageStore } from '../../stores/languageStore';
import { Chip } from '../ui/Chip';
import { CheckIcon, ChevronDownIcon, CloseIcon } from '../ui/icons';
import { cx } from '../ui/overlay';
import { rangeSeparatorFor, type SectionId } from './searchFilterPresets';

const MAX_DIGITS = 16;

function digitsOnly(value: string): string {
  return value.replace(/[^\d]/g, '').slice(0, MAX_DIGITS);
}

/* ─── 折りたたみセクション ─── */
export function FilterSection({ id, title, summary, open, onToggle, info, children }: {
  id: SectionId;
  title: string;
  summary: string;
  open: boolean;
  onToggle: (id: SectionId) => void;
  info?: ReactNode;
  children: ReactNode;
}) {
  const bodyId = useId();
  const summaryId = useId();
  const titleRef = useRef<HTMLSpanElement>(null);
  const [infoLeft, setInfoLeft] = useState<number | null>(null);

  // The ⓘ cannot live inside the header button; it is laid over a gap kept right after the title.
  useLayoutEffect(() => {
    const title = titleRef.current;
    if (!info || !title) return undefined;
    const update = () => setInfoLeft(title.offsetLeft + title.offsetWidth + 4);
    update();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(title);
    return () => observer.disconnect();
  }, [info]);

  return (
    <div className="filter-section">
      <div className="relative flex items-center">
        <button
          type="button"
          className="filter-section-header"
          onClick={() => onToggle(id)}
          aria-expanded={open}
          aria-controls={bodyId}
          aria-describedby={summary ? summaryId : undefined}
        >
          <span ref={titleRef} className="filter-section-title">{title}</span>
          {info && <span aria-hidden="true" className="w-8 shrink-0 max-sm:w-10" />}
          {summary && <span id={summaryId} className="filter-section-summary">{summary}</span>}
          <span aria-hidden="true" className="filter-section-chevron" data-open={open}>
            <ChevronDownIcon size={20} />
          </span>
        </button>
        {info && (
          <div
            className="absolute top-1/2 -translate-y-1/2"
            style={{ left: infoLeft ?? 0, visibility: infoLeft === null ? 'hidden' : undefined }}
          >
            {info}
          </div>
        )}
      </div>
      <div id={bodyId} className="filter-section-body" data-open={open} inert={!open}>
        <div className="filter-section-content">
          {children}
        </div>
      </div>
    </div>
  );
}

export function QuickOption({ label, detail, selected, onSelect, removable = true }: {
  label: string;
  detail?: string;
  selected: boolean;
  onSelect: () => void;
  removable?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cx(
        '-mx-2 flex min-h-9 w-[calc(100%+1rem)] cursor-pointer items-center gap-1 rounded-chip px-2 py-1.5 text-left text-sm leading-5 text-yt-text transition-colors duration-150 hover:bg-yt-tonal',
        selected ? 'font-bold' : 'font-normal',
      )}
    >
      <span className="min-w-0 flex-1">
        {label}
        {detail && <span className="ml-1 text-xs font-normal text-yt-text-secondary tabular-nums">{detail}</span>}
      </span>
      {selected && (removable
        ? <CloseIcon size={16} className="shrink-0 text-yt-text-secondary" />
        : <CheckIcon size={16} className="shrink-0 text-yt-text" />)}
    </button>
  );
}

export function QuickColumn({ heading, children }: { heading: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <div role="group" aria-labelledby={headingId} className="min-w-0">
      <p id={headingId} className="m-0 mb-1 text-xs leading-4 font-medium text-yt-text-secondary">{heading}</p>
      <div className="flex flex-col">{children}</div>
    </div>
  );
}

function NumberField({ value, onChange, label, placeholder, unit, invalid, inputRef }: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  unit: string;
  invalid: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={value}
        placeholder={placeholder}
        onChange={event => onChange(digitsOnly(event.target.value))}
        className={cx(
          'h-10 w-full min-w-0 rounded-chip border bg-yt-field pl-3 text-sm leading-5 text-yt-text tabular-nums outline-none transition-colors duration-150 placeholder:text-yt-text-disabled focus:border-yt-focus',
          unit ? 'pr-12' : 'pr-3',
          invalid ? 'border-yt-danger' : 'border-yt-field-border',
        )}
      />
      {unit && (
        <span aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-yt-text-secondary">
          {unit}
        </span>
      )}
    </div>
  );
}

export function RangeField({ label, unit, from, to, onFrom, onTo, error, errorKey, info, fromRef }: {
  label: string;
  unit: string;
  from: string;
  to: string;
  onFrom: (value: string) => void;
  onTo: (value: string) => void;
  error?: AdvancedRangeError;
  errorKey: AdvancedRangeKey;
  info?: ReactNode;
  fromRef?: RefObject<HTMLInputElement | null>;
}) {
  const t = useTranslateSourceText();
  const language = useLanguageStore(state => state.language);
  const errorId = useId();
  const limits = getAdvancedRangeLimits(errorKey);
  const errorText = error === 'order'
    ? t('最小は最大以下にしてください')
    : error === 'bounds'
      ? t('{min}〜{max}の範囲で入力してください', { min: limits.min.toLocaleString(), max: limits.max.toLocaleString() })
      : null;
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0" aria-describedby={errorText ? errorId : undefined}>
      <legend className="mb-1.5 flex min-h-8 items-center gap-0.5 p-0 text-xs leading-4 font-medium text-yt-text-secondary">
        {label}
        {info}
      </legend>
      <div className="flex items-center gap-2">
        <NumberField
          value={from}
          onChange={onFrom}
          label={t('{label}（最小）', { label })}
          placeholder={t('最小')}
          unit={unit}
          invalid={Boolean(error)}
          inputRef={fromRef}
        />
        <span aria-hidden="true" className="text-yt-text-secondary">{rangeSeparatorFor(language)}</span>
        <NumberField
          value={to}
          onChange={onTo}
          label={t('{label}（最大）', { label })}
          placeholder={t('最大')}
          unit={unit}
          invalid={Boolean(error)}
        />
      </div>
      {errorText && <p id={errorId} className="m-0 mt-1 text-xs leading-4 text-yt-danger">{errorText}</p>}
    </fieldset>
  );
}

export function SuggestionList({ items, onSelect }: {
  items: { id: number; label: string; detail?: string }[];
  onSelect: (item: { id: number; label: string; detail?: string }) => void;
}) {
  return (
    <ul className="m-0 mt-2 max-h-56 list-none overflow-y-auto overscroll-contain rounded-chip bg-yt-menu p-0 py-1">
      {items.map(item => (
        <li key={item.id}>
          <button
            type="button"
            className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-sm leading-5 text-yt-text hover:bg-yt-tonal focus-visible:bg-yt-tonal focus-visible:outline-none"
            onMouseDown={event => event.preventDefault()}
            onClick={() => onSelect(item)}
          >
            <span className="truncate">{item.label}</span>
            {item.detail && <span className="shrink-0 text-xs text-yt-text-secondary">{item.detail}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

export function SelectField({ id, label, value, onChange, children, className }: {
  id?: string;
  /** aria-label when there is no visible <label for={id}>. */
  label?: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('relative', className)}>
      <select
        id={id}
        aria-label={label}
        value={value}
        onChange={event => onChange(event.target.value)}
        className="h-10 w-full cursor-pointer appearance-none rounded-chip border border-yt-field-border bg-yt-field pl-3 pr-9 text-sm leading-5 text-yt-text outline-none transition-colors duration-150 focus:border-yt-focus"
      >
        {children}
      </select>
      <span aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 flex -translate-y-1/2 text-yt-text-secondary">
        <ChevronDownIcon size={20} />
      </span>
    </div>
  );
}

export function MatchModeChips<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map(option => (
        <Chip key={option.value} selected={value === option.value} onClick={() => onChange(option.value)}>
          {option.label}
        </Chip>
      ))}
    </div>
  );
}

export function FieldLabel({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 flex min-h-8 items-center text-xs leading-4 font-medium text-yt-text-secondary">
      {children}
    </label>
  );
}
