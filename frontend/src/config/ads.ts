export interface AudioAd {
  id: string;
  src: string;
  title: string;
  subtitle: string;
  cover: string;
}

export const AD_FREQUENCY_SONGS = 3;
export const AD_SKIP_FREQUENCY = 4;

export const AUDIO_ADS: AudioAd[] = [
  {
    id: 'ad-pro-1',
    src: '/ads/ad-pro-1.mp3',
    title: 'Quảng cáo • BinMusic Pro',
    subtitle: 'Nâng cấp Pro để nghe nhạc không quảng cáo',
    cover: '/icons/icon-192.png',
  },
  {
    id: 'ad-pro-2',
    src: '/ads/ad-pro-2.mp3',
    title: 'Quảng cáo • BinMusic Pro',
    subtitle: 'Nâng cấp Pro để nghe nhạc không quảng cáo',
    cover: '/icons/icon-192.png',
  },
];

export function pickRandomAudioAd(lastAdId?: string | null): AudioAd {
  if (AUDIO_ADS.length <= 1) return AUDIO_ADS[0];
  const candidates = lastAdId ? AUDIO_ADS.filter((a) => a.id !== lastAdId) : AUDIO_ADS;
  const pool = candidates.length > 0 ? candidates : AUDIO_ADS;
  return pool[Math.floor(Math.random() * pool.length)];
}
