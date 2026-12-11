import { useEffect, useState, type CSSProperties } from 'react';
import { extractArtworkColors, getCachedArtworkPalette, getFallbackArtworkPalette, type ArtworkColorPalette } from '../utils/color';

type AmbientPalette = { primary: string; secondary: string };
const emerald: AmbientPalette = { primary: '17 156 105', secondary: '22 88 98' };

function blend(colors: [number, number, number], base: number[]): string {
  return colors.map((channel, index) => Math.round(channel * 0.48 + base[index] * 0.52)).join(' ');
}

export function AmbientGlass({
  artwork, identity, active = true, playerPalette,
}: {
  artwork?: string;
  identity?: string;
  active?: boolean;
  playerPalette?: ArtworkColorPalette;
}) {
  const [mesh, setMesh] = useState({ layers: [emerald, emerald], visible: 0 });

  useEffect(() => {
    let cancelled = false;
    const show = (palette: AmbientPalette) => {
      if (cancelled) return;
      setMesh((old) => {
        const current = old.layers[old.visible];
        if (current.primary === palette.primary && current.secondary === palette.secondary) return old;
        const visible = 1 - old.visible;
        const layers = [...old.layers];
        layers[visible] = palette;
        return { layers, visible };
      });
    };
    if (playerPalette) {
      show({
        primary: playerPalette.primary.join(' '),
        secondary: playerPalette.secondary.join(' '),
      });
    } else if (!artwork || !identity) {
      show(emerald);
    } else {
      const update = (palette: ReturnType<typeof getFallbackArtworkPalette>) => show({
        primary: blend(palette.primary, [17, 156, 105]),
        secondary: blend(palette.secondary, [22, 88, 98]),
      });
      update(getCachedArtworkPalette(identity) ?? getFallbackArtworkPalette(identity));
      void extractArtworkColors(artwork, identity).then(update, () => {});
    }
    return () => { cancelled = true; };
  }, [artwork, identity, playerPalette]);

  return (
    <div className={`lg-ambient${playerPalette ? ' lg-ambient-player' : ''}${active ? '' : ' is-quiet'}`} aria-hidden="true">
      {mesh.layers.map((palette, index) => (
        <div
          key={index}
          className={`lg-ambient-layer${mesh.visible === index ? ' is-visible' : ''}`}
          style={{
            '--ambient-primary': palette.primary,
            '--ambient-secondary': palette.secondary,
          } as CSSProperties}
        />
      ))}
    </div>
  );
}
