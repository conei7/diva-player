import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { useLanguageStore } from '../stores/languageStore';
import AboutPage from './AboutPage';

const initialLanguage = useLanguageStore.getState().language;

describe('AboutPage', () => {
  afterEach(() => { useLanguageStore.setState({ language: initialLanguage }); });

  // YouTube's API policies require the first two; VocaDB's licence requires the third.
  it.each(['ja', 'en'] as const)('links the terms, the privacy policy and VocaDB (%s)', language => {
    useLanguageStore.setState({ language });
    const html = renderToStaticMarkup(<AboutPage />);
    expect(html).toContain('href="https://www.youtube.com/t/terms"');
    expect(html).toContain('href="https://policies.google.com/privacy');
    expect(html).toContain('href="https://vocadb.net"');
    expect(html).toContain('YouTube API Services');
    expect(html.match(/<h2/g)).toHaveLength(4);
  });
});
