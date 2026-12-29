import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkBackendHealth,
  isBackendCheckDue,
  resolveBackendConnectivityStatus,
} from '../../api/backendHealth';
import type { BackendCheck } from '../../api/backendHealth';
import { useTranslateSourceText } from '../../i18n';
import { showToast } from '../../stores/toastStore';
import { API_FAILURE_EVENT } from '../../utils/requestScheduler';
import Button from '../ui/Button';
import Popover from '../ui/Popover';
import { OfflineIcon, WarningIcon } from '../ui/icons';

/** How often the tab looks whether a check is due; most looks send nothing. */
const TICK_MS = 10_000;
const CHECK_TIMEOUT_MS = 5_000;

/**
 * One-line connection band under the top bar (DESIGN_SPEC §6.1.6). Offline: 「オフラインです」
 * (re-checked automatically when the browser is back online). Server unreachable:
 * 「一部の機能を利用できません」 with [詳細] (what is unavailable) and [再試行].
 * Checked every 5 minutes while the tab is visible (every 30 seconds while the server is
 * unreachable), after a failed API request and on online / offline events.
 */
export default function BackendStatusNotice() {
  const t = useTranslateSourceText();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [checking, setChecking] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const checkInFlightRef = useRef<Promise<void> | null>(null);
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const wasOfflineRef = useRef(false);
  const lastCheckRef = useRef<BackendCheck | null>(null);
  // A request failed since the last check. Kept until a check answers: the tab may be hidden now.
  const requestFailedRef = useRef(false);
  // Raised when the network goes or comes back, so a check from before it is not believed.
  const networkChangesRef = useRef(0);

  const check = useCallback(async () => {
    if (checkInFlightRef.current) return checkInFlightRef.current;

    const request = (async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setOnline(false);
        setAvailable(false);
        setChecking(false);
        return;
      }

      setOnline(true);
      setChecking(true);
      requestFailedRef.current = false;
      const networkChanges = networkChangesRef.current;
      const healthy = await checkBackendHealth({ timeoutMs: CHECK_TIMEOUT_MS });
      if (networkChanges !== networkChangesRef.current) return;
      lastCheckRef.current = { at: Date.now(), healthy };
      setAvailable(healthy);
      setChecking(false);
    })();
    checkInFlightRef.current = request.finally(() => {
      checkInFlightRef.current = null;
    });
    return checkInFlightRef.current;
  }, []);

  useEffect(() => {
    let active = true;
    const runCheck = async () => {
      if (!active) return;
      await check();
    };
    let shownOnline = navigator.onLine;
    const handleOnline = () => {
      shownOnline = true;
      networkChangesRef.current += 1;
      setOnline(true);
      // Hide the band while the server is checked again instead of flashing the outage message.
      setAvailable(null);
      void Promise.resolve(checkInFlightRef.current).then(runCheck);
    };
    const handleOffline = () => {
      shownOnline = false;
      networkChangesRef.current += 1;
      setOnline(false);
      setAvailable(false);
      setChecking(false);
    };

    const handleTick = () => {
      if (document.hidden) return;
      // A tab that was frozen can miss the online / offline events.
      if (navigator.onLine !== shownOnline) (navigator.onLine ? handleOnline : handleOffline)();
      else if (shownOnline && isBackendCheckDue(lastCheckRef.current, Date.now(), requestFailedRef.current)) void runCheck();
    };
    const handleApiFailure = () => {
      requestFailedRef.current = true;
      handleTick();
    };

    void runCheck();
    const interval = window.setInterval(handleTick, TICK_MS);
    document.addEventListener('visibilitychange', handleTick);
    window.addEventListener(API_FAILURE_EVENT, handleApiFailure);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleTick);
      window.removeEventListener(API_FAILURE_EVENT, handleApiFailure);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [check]);

  const status = resolveBackendConnectivityStatus({ available, online });

  // Coming back from offline is announced once; the server band simply disappears when it recovers.
  useEffect(() => {
    if (status === 'offline') {
      wasOfflineRef.current = true;
    } else if (status === 'healthy' && wasOfflineRef.current) {
      wasOfflineRef.current = false;
      showToast(t('オンラインに戻りました'));
    }
  }, [status, t]);

  if (status === 'healthy' || status === 'checking') return null;

  const offline = status === 'offline';

  return (
    <div
      data-testid="backend-status-notice"
      className="flex h-10 items-center gap-3 bg-yt-tonal-solid px-4 text-sm leading-5 text-yt-text max-sm:h-9 max-sm:gap-2 max-sm:px-3"
    >
      {offline
        ? <OfflineIcon size={20} className="text-yt-text-secondary" />
        : <WarningIcon size={20} className="text-yt-warning" />}
      <span role="status" aria-live="polite" className="min-w-0 flex-1 truncate">
        {offline ? t('オフラインです') : t('一部の機能を利用できません')}
      </span>
      {!offline && (
        <div className="-mr-2 flex shrink-0 items-center">
          <Button
            ref={detailsButtonRef}
            variant="text"
            size="sm"
            aria-haspopup="dialog"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(open => !open)}
          >
            {t('詳細')}
          </Button>
          <Button variant="text" size="sm" disabled={checking} onClick={() => void check()}>
            {checking ? t('確認中…') : t('再試行')}
          </Button>
          <Popover
            anchor={detailsButtonRef}
            open={detailsOpen}
            onClose={() => setDetailsOpen(false)}
            placement="bottom-end"
            width={320}
            label={t('詳細')}
          >
            {t('使えない機能: 詳細検索・再生数・急上昇・一部のおすすめ')}
          </Popover>
        </div>
      )}
    </div>
  );
}
