import { useEffect, useRef, useState } from 'react';

export function MarqueeTitle({ title, className = '' }: { title: string; className?: string }) {
  const viewportRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const viewport = viewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;
    const measure = () => setOverflow(text.getBoundingClientRect().width > viewport.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(text);
    return () => observer.disconnect();
  }, [title]);

  return (
    <span ref={viewportRef} className={`marquee-title ${className}${overflow ? ' is-overflowing' : ''}`}>
      <span key={title} className="marquee-title-belt">
        <span ref={textRef}>{title}</span>
        {overflow && <span aria-hidden="true">{title}</span>}
      </span>
    </span>
  );
}
