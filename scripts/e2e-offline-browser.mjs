// The E2E tests run the built app on a local server and answer its API calls
// themselves. Chrome is started so that every other host fails to resolve:
// web fonts, the real VocaDB and the video sites' players can then not change
// a result, and a request a test forgot to answer fails at once instead of
// reaching the internet. Answers a test gives with request.respond() never
// resolve a host, so they still work.
//
// The host of the base URL stays reachable, so a test can still be pointed at
// a deployed site by hand. Chrome applies the rule to IP addresses too, so the
// loopback addresses are listed.

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function offlineHostResolverRules(baseUrl) {
  const hosts = new Set(LOCAL_HOSTS);
  if (baseUrl !== undefined) hosts.add(new URL(String(baseUrl)).hostname);
  return ['MAP * ~NOTFOUND', ...[...hosts].map(host => `EXCLUDE ${host}`)].join(', ');
}

export function offlineBrowserArgs(baseUrl) {
  return [`--host-resolver-rules=${offlineHostResolverRules(baseUrl)}`];
}
