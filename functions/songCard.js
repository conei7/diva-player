import { onRequest as requestBackend } from './backend-api/[[path]].js';

// Link previews (X, Discord, LINE, Slack, …) read the HTML without running the app, so the song's
// name goes into the tags for them only. Everybody else gets the unchanged page without a wait.
const PREVIEW_AGENTS = /(?<!cu)bot|crawler|spider|facebookexternalhit|line-poker|whatsapp|mastodon|misskey|cardyb|embed|preview/i;
const SONG_TIMEOUT_MS = 4_000;

function escapeAttribute(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function requestedSongId(request) {
  const url = new URL(request.url);
  if (url.pathname.replace(/\/+$/, '') !== '/watch') return null;
  if (!PREVIEW_AGENTS.test(request.headers.get('user-agent') ?? '')) return null;
  const id = url.searchParams.get('v') ?? '';
  return /^[1-9]\d{0,8}$/.test(id) ? id : null;
}

function songImage(song) {
  const pvs = Array.isArray(song.pvs) ? song.pvs.filter(pv => !pv?.disabled) : [];
  const youtube = pvs.find(pv => pv.service === 'Youtube' && /^[\w-]{11}$/.test(pv.pvId ?? ''));
  if (youtube) return `https://i.ytimg.com/vi/${youtube.pvId}/hqdefault.jpg`;
  const other = pvs.find(pv => /^https?:\/\//.test(pv.thumbUrl ?? ''));
  return other ? other.thumbUrl.replace(/^http:/, 'https:') : null;
}

/** The song a link preview asks for, or null: a normal visit, an unknown song or a slow server. */
export async function previewSong({ request, env, waitUntil }) {
  const id = requestedSongId(request);
  if (!id) return null;
  try {
    const target = new URL(`/backend-api/api/songs/batch?ids=${id}&compact=true`, request.url);
    const response = await requestBackend({
      request: new Request(target, { headers: request.headers, signal: AbortSignal.timeout(SONG_TIMEOUT_MS) }),
      env,
      waitUntil,
    });
    if (!response.ok) return null;
    const song = (await response.json()).items?.find(item => String(item?.id) === id);
    return song?.name ? { id, name: song.name, artist: song.artistString ?? '', image: songImage(song) } : null;
  } catch {
    return null;
  }
}

export function withSongTags(html, song, origin) {
  const title = song.artist ? `${song.name} — ${song.artist}` : song.name;
  const tags = {
    'og:title': title,
    'og:description': 'DIVA Player で聴く',
    'og:url': `${origin}/watch?v=${song.id}`,
    ...(song.image ? { 'og:image': song.image } : {}),
  };
  let result = html.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeAttribute(title)} | DIVA Player</title>`);
  for (const [property, value] of Object.entries(tags)) {
    result = result.replace(
      new RegExp(`(<meta property="${property}" content=")[^"]*(")`),
      (_, before, after) => `${before}${escapeAttribute(value)}${after}`,
    );
  }
  return result;
}
