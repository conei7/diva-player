import { describe, expect, it } from 'vitest';
import { isSameSongVersion } from './sameSongVersion';

const song = (name: string, artistString: string) => ({ name, artistString });

describe('isSameSongVersion', () => {
  it('finds another upload or singer of the same song', () => {
    expect(isSameSongVersion(song('ローリンガール', 'wowaka feat. 初音ミク'), song('ローリンガール', 'wowaka feat. 初音ミク'))).toBe(true);
    expect(isSameSongVersion(song('SPiCa', 'とくP feat. 初音ミク'), song('SPiCa', '三重の人, とくP feat. 初音ミク'))).toBe(true);
    expect(isSameSongVersion(song('Hello World !', 'A feat. X'), song('hello world!', 'A feat. Y'))).toBe(true);
  });

  it('keeps other songs: the same title by someone else, or another title', () => {
    expect(isSameSongVersion(song('雨', 'A feat. X'), song('雨', 'B feat. X'))).toBe(false);
    expect(isSameSongVersion(song('雨', 'A feat. X'), song('雨上がり', 'A feat. X'))).toBe(false);
    expect(isSameSongVersion(song('!', 'A'), song('?', 'A'))).toBe(false);
    expect(isSameSongVersion(song('雨', ''), song('雨', ''))).toBe(false);
  });
});
