import type { ReactNode } from 'react';
import { PageHeader, PageShell } from '../components/ui/PageHeader';
import { useTranslateSourceText } from '../i18n';
import { useLanguageStore, type AppLanguage } from '../stores/languageStore';

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-yt-text underline underline-offset-2 hover:text-yt-text-secondary">
      {children}
    </a>
  );
}

interface Section {
  heading: string;
  body: ReactNode;
}

/**
 * What the site is, the terms of the services it uses, and what happens to the visitor's data
 * (YouTube's API policies ask for the links and the data part). Both languages are whole texts
 * here, not source texts: a translated page reads better than translated sentences, and the
 * English file is loaded on every page.
 */
const SECTIONS: Record<AppLanguage, readonly Section[]> = {
  ja: [
    {
      heading: 'DIVA Player',
      body: (
        <>
          <p>ボカロ曲のプレイヤーです。非公式の個人サイトです。</p>
          <p>
            曲のデータ: <External href="https://vocadb.net">VocaDB</External>（
            <External href="https://creativecommons.org/licenses/by/4.0/deed.ja">CC BY 4.0</External>、加工あり）
          </p>
        </>
      ),
    },
    {
      heading: '利用規約',
      body: (
        <p>
          YouTube API Servicesを使用しています。利用した時点で<External href="https://www.youtube.com/t/terms">YouTube利用規約</External>に同意したものとみなします。
        </p>
      ),
    },
    {
      heading: 'プライバシー',
      body: (
        <ul className="list-disc space-y-1 pl-5">
          <li>履歴・評価・プレイリスト・設定はブラウザに保存されます。</li>
          <li>検索語と曲のIDはサーバーに送信されます。履歴・評価・プレイリストの曲のIDも、おすすめやマップのために送信されます。</li>
          <li>送信された内容は、ブラウザの種類と一緒にログに残ることがあります。</li>
          <li>IPアドレスはアクセス制限に使い、ログには残しません。</li>
          <li>取り込んだプレイリストはサーバーに最長30日保存されます。</li>
          <li>独自の広告やアクセス解析はありません。</li>
        </ul>
      ),
    },
    {
      heading: '外部サービス',
      body: (
        <>
          <p>次のサービスにIPアドレスなどが送信されます。Cookieが使われることもあります。</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>YouTube、Google Fonts（<External href="https://policies.google.com/privacy?hl=ja">Googleプライバシーポリシー</External>）</li>
            <li>ニコニコ動画、SoundCloud、Bilibili、VocaDB</li>
            <li>Cloudflare（配信）</li>
            <li>サムネイル画像の配信元（piapro、Bandcamp、Vimeoなど）</li>
          </ul>
        </>
      ),
    },
  ],
  en: [
    {
      heading: 'DIVA Player',
      body: (
        <>
          <p>A Vocaloid music player. Unofficial, run by one person.</p>
          <p>
            Song data: <External href="https://vocadb.net">VocaDB</External> (
            <External href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</External>, modified)
          </p>
        </>
      ),
    },
    {
      heading: 'Terms',
      body: (
        <p>
          This site uses YouTube API Services. By using it you agree to the{' '}
          <External href="https://www.youtube.com/t/terms">YouTube Terms of Service</External>.
        </p>
      ),
    },
    {
      heading: 'Privacy',
      body: (
        <ul className="list-disc space-y-1 pl-5">
          <li>History, ratings, playlists and settings are stored in your browser.</li>
          <li>Searches and song IDs are sent to the server, including the IDs of songs in your history, ratings and playlists, which are used for recommendations and maps.</li>
          <li>What is sent may be logged with your browser type.</li>
          <li>IP addresses are used for rate limiting and are not logged.</li>
          <li>Imported playlists are stored on the server for up to 30 days.</li>
          <li>No ads or analytics of our own.</li>
        </ul>
      ),
    },
    {
      heading: 'Third-party services',
      body: (
        <>
          <p>These services receive your IP address and similar data, and may use cookies.</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>YouTube, Google Fonts (<External href="https://policies.google.com/privacy">Google Privacy Policy</External>)</li>
            <li>Niconico, SoundCloud, Bilibili, VocaDB</li>
            <li>Cloudflare (hosting)</li>
            <li>Thumbnail image hosts (piapro, Bandcamp, Vimeo and others)</li>
          </ul>
        </>
      ),
    },
  ],
};

/** AboutPage - このサイトについて（使っているサービスの規約、データの扱い） */
export default function AboutPage() {
  const t = useTranslateSourceText();
  const language = useLanguageStore(state => state.language);
  return (
    <PageShell className="pb-10">
      <PageHeader title={t('このサイトについて')} />
      <div data-testid="about-page" className="max-w-[720px] space-y-8 text-sm leading-6 text-yt-text">
        {SECTIONS[language].map(section => (
          <section key={section.heading} className="space-y-3">
            <h2 className="m-0 text-base font-bold leading-[22px]">{section.heading}</h2>
            {section.body}
          </section>
        ))}
      </div>
    </PageShell>
  );
}
