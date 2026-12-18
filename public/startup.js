// Warm only the first page of the default Home ranking before React mounts.
// Keep this same-origin script compatible with the production script-src CSP.
(function (location) {
  // External fonts must not block deferred scripts, the first API request or
  // first paint. Switch the already downloaded stylesheet to screen media.
  // Keep the handler here rather than inline so the production CSP still holds.
  var fonts = document.getElementById('diva-fonts');
  if (fonts) {
    var applyFonts = function () { fonts.media = 'all'; };
    fonts.addEventListener('load', applyFonts, { once: true });
    // A cached stylesheet may have loaded before this deferred script runs.
    if (fonts.sheet) applyFonts();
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
  var isHome = normalizedPath === '' || normalizedPath === '/diva-player';
  if (!isHome || params.has('q') || params.has('artistId')) return;

  function startPopularPage(start, count) {
    var url = '/backend-api/api/songs/search?sort=FavoritedTimes&order=desc&start=' + start
      + '&maxResults=' + count + '&onlyWithPVs=true&discoveryOnly=true&compact=true&includeTotal=false';
    var response = fetch(url);
    response.catch(function () {});
    var request = {
      url: url,
      response: response,
      data: response.then(function (result) {
        if (!result.ok) throw new Error('Startup search failed');
        return result.clone().json();
      }),
    };
    request.data.catch(function () {});
    return request;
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
