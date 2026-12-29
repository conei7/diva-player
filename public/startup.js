// Sends the first requests of Home, a song page and a search before React mounts.
// Keep this same-origin script compatible with the production script-src CSP.
(function (location) {
  // External fonts must not block deferred scripts, the first API request or
  // first paint. Switch the already downloaded stylesheet to screen media.
  // Keep the handler here rather than inline so the production CSP still holds.
  function applyWhenLoaded(link) {
    var apply = function () { link.media = 'all'; };
    link.addEventListener('load', apply, { once: true });
    // A cached stylesheet may have loaded before this deferred script runs.
    if (link.sheet) apply();
  }
  var fonts = document.getElementById('diva-fonts');
  if (fonts) {
    applyWhenLoaded(fonts);
    // Phones draw Japanese with their own font: the web font costs over 1 MB on a first visit.
    // The short side of the screen, unlike the window width, stays the same when a phone is turned.
    var isPhone = window.matchMedia('(pointer: coarse)').matches
      && Math.min(window.screen.width, window.screen.height) < 640;
    if (!isPhone) {
      var japaneseFonts = document.createElement('link');
      japaneseFonts.id = 'diva-fonts-ja';
      japaneseFonts.rel = 'stylesheet';
      japaneseFonts.media = 'print';
      japaneseFonts.href = 'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400..700&display=swap';
      applyWhenLoaded(japaneseFonts);
      document.head.appendChild(japaneseFonts);
    }
  }
  // Apply the saved mode before React loads, including direct links to other pages.
  try {
    var mode = JSON.parse(localStorage.getItem('diva_themeMode'));
    document.documentElement.dataset.theme = mode === 'light' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  } catch (_) { /* Unavailable storage keeps the default dark theme. */ }
  try {
    document.documentElement.dataset.uiLayout = JSON.parse(localStorage.getItem('diva_uiLayout')) === 'music' ? 'music' : 'standard';
  } catch (_) { /* The standard layout. */ }
  var normalizedPath = location.pathname.replace(/\/+$/, '');
  var params = new URLSearchParams(location.search);

  // The app's own request for the same URL takes the response once (scheduleFetch). When the URLs
  // or the answer do not fit, the app simply asks itself.
  function startRequest(path) {
    var url = '/backend-api/api/' + path;
    var response = fetch(url);
    response.catch(function () {});
    var responses = window.__DIVA_STARTUP_RESPONSES__ = window.__DIVA_STARTUP_RESPONSES__ || {};
    responses[url] = { response: response, startedAt: Date.now() };
  }

  // A song page: the details and the first window of its two recommendation lists.
  if (/^(\/diva-player)?\/(watch|playing)$/.test(normalizedPath)) {
    var songId = Number(params.get('v'));
    if (!Number.isSafeInteger(songId) || songId <= 0) return;
    startRequest('songs/details?ids=' + songId);
    startRequest('recommend?songId=' + songId + '&sessionProgress=0&count=96&offset=0&cards=true');
    startRequest('recommend/audio?songId=' + songId + '&count=96&offset=0&cards=true');
    return;
  }

  var isHome = normalizedPath === '' || normalizedPath === '/diva-player';
  if (!isHome) return;

  if (params.has('q') || params.has('artistId')) {
    // The first page of the results, in the order buildSearchQuery writes the conditions.
    var query = (params.get('q') || '').trim();
    var type = params.get('type');
    var artistId = /^\d+$/.test(params.get('artistId') || '') ? Number(params.get('artistId')) : 0;
    var search = new URLSearchParams();
    if (query) {
      // These look the name up first and may search by artist instead.
      if (type === 'producer' || type === 'vocalist') return;
      search.set('query', query);
    } else {
      if (!Number.isSafeInteger(artistId) || artistId <= 0) return;
      search.set('artistIds', String(artistId));
      if (params.get('artistRole')) search.set('artistRole', params.get('artistRole'));
    }
    try {
      // The saved filters add conditions of their own.
      if (JSON.parse(localStorage.getItem('diva-global-filters')).state.enabled === true) return;
    } catch (_) { /* Nothing saved: no filters. */ }
    startRequest('songs/search?' + search + '&sort=TotalViews&order=desc&start=0&maxResults=24&onlyWithPVs=true&compact=true');
    return;
  }

  function startPopularPage(start, count) {
    var url = '/backend-api/api/songs/search?sort=FavoritedTimes&order=desc&start=' + start
      + '&maxResults=' + count + '&onlyWithPVs=true&discoveryOnly=true&compact=true&includeTotal=false';
    var response = fetch(url);
    response.catch(function () {});
    return { url: url, response: response };
  }

  // The same first page as HomePage (FIRST_HOME_PAGE_SIZE).
  window.__DIVA_STARTUP_POPULAR__ = startPopularPage(0, 24);

  // Last start's personal request (HOME_FEED_REQUEST_STORAGE_KEY): eligibility, seeds and their
  // recommendations arrive while React loads. Home uses it only if its seeds still match.
  try {
    var body = localStorage.getItem('diva-home-feed-request');
    var seeds = body && JSON.parse(body).seedCandidates;
    // HOME_FEED_UNSUPPORTED_UNTIL_KEY: an older API without the endpoint is not asked for an hour.
    var unsupported = Number(localStorage.getItem('diva-home-feed-unsupported-until') || 0) > Date.now();
    if (!unsupported && Array.isArray(seeds) && seeds.length > 0) {
      var feed = fetch('/backend-api/api/recommend/home-feed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
      });
      feed.catch(function () {});
      window.__DIVA_STARTUP_HOME_FEED__ = { body: body, seedCandidates: JSON.stringify(seeds), response: feed };
    }
  } catch (_) { /* Home sends the request itself. */ }
}(window.location));
