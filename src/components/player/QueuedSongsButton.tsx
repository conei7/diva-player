import { useRootLayoutVariable } from '../../hooks/useRootLayoutVariable';
import { useTranslateSourceText } from '../../i18n';
import { usePlayerStore } from '../../stores/playerStore';
import Button from '../ui/Button';
import { QueueMusicIcon } from '../ui/icons';

/**
 * 「キュー 3曲」 in the mini player's corner while songs wait in the queue and nothing has been played
 * (曲を選択 > キューに追加 does not start playback). There is no mini player with its queue button then,
 * so this is the way back to the queue once its drawer is closed. It stays mounted under the open
 * drawer, which returns the focus to it.
 */
export default function QueuedSongsButton() {
  const t = useTranslateSourceText();
  // The sources already have the full length while a saved queue is loading.
  const count = usePlayerStore(state => state.queue.length || state.queueSources.length);
  const queueDrawerOpen = usePlayerStore(state => state.queueDrawerOpen);
  const toggleQueueDrawer = usePlayerStore(state => state.toggleQueueDrawer);
  // Toasts and the page's end keep clear of it, as of the mini player (they never show together).
  useRootLayoutVariable('--floating-player-clearance', '56px');

  return (
    <Button
      variant="primary"
      size="lg"
      icon={<QueueMusicIcon />}
      aria-haspopup="dialog"
      aria-expanded={queueDrawerOpen}
      data-testid="queued-songs-button"
      className="fixed right-4 bottom-[calc(max(var(--bottom-nav-height,0px),env(safe-area-inset-bottom,0px))_+_8px)] z-[var(--z-mini-player,45)] shadow-[0_4px_16px_rgba(0,0,0,0.4)]"
      onClick={toggleQueueDrawer}
    >
      {t('キュー')} {count === 1 ? t('1曲') : t('{count}曲', { count })}
    </Button>
  );
}
