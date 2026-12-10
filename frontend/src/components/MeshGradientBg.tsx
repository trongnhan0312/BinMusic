import React, { useEffect, useRef, useState } from 'react';

export type RgbTuple = [number, number, number];

interface MeshGradientBgProps {
  colors: [RgbTuple, RgbTuple, RgbTuple, RgbTuple];
  isActive: boolean;
  isPlaying: boolean;
  className?: string;
}

const VERTEX_SHADER_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `
precision mediump float;
varying vec2 v_uv;
uniform float u_time;
uniform vec3 u_c0;
uniform vec3 u_c1;
uniform vec3 u_c2;
uniform vec3 u_c3;

void main() {
  vec2 uv = v_uv;
  float t = u_time * 0.22;

  // Organic Apple Music / Kawarp style fluid domain warp
  vec2 p = uv;
  p.x += 0.14 * sin(uv.y * 3.1 + t * 1.15) + 0.08 * cos(uv.x * 2.4 - t * 0.85);
  p.y += 0.14 * cos(uv.x * 2.9 - t * 1.05) + 0.08 * sin(uv.y * 2.2 + t * 0.75);

  // 4 moving color anchors
  vec2 a0 = vec2(0.28 + 0.20 * sin(t * 0.9),  0.72 + 0.16 * cos(t * 0.7));
  vec2 a1 = vec2(0.74 + 0.18 * cos(t * 0.8),  0.66 + 0.18 * sin(t * 0.6));
  vec2 a2 = vec2(0.32 + 0.22 * cos(t * 0.65), 0.26 + 0.18 * sin(t * 0.95));
  vec2 a3 = vec2(0.72 + 0.18 * sin(t * 0.75), 0.28 + 0.16 * cos(t * 0.85));

  float w0 = exp(-3.2 * dot(p - a0, p - a0));
  float w1 = exp(-3.0 * dot(p - a1, p - a1));
  float w2 = exp(-2.9 * dot(p - a2, p - a2));
  float w3 = exp(-3.1 * dot(p - a3, p - a3));
  float wSum = w0 + w1 + w2 + w3 + 0.0001;

  vec3 col = (u_c0 * w0 + u_c1 * w1 + u_c2 * w2 + u_c3 * w3) / wSum;

  // Subtle depth vignette so foreground white typography & glass controls stay crisp
  float vig = smoothstep(1.18, 0.15, length((uv - vec2(0.5, 0.44)) * vec2(1.0, 1.15)));
  col *= (0.48 + 0.42 * vig);

  gl_FragColor = vec4(col, 1.0);
}
`;

const CANVAS_INTERNAL_RES = 288;
const COLOR_LERP_MS = 800;

function toNormRgb(c: RgbTuple): [number, number, number] {
  return [c[0] / 255, c[1] / 255, c[2] / 255];
}

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export const MeshGradientBg: React.FC<MeshGradientBgProps> = React.memo(
  ({ colors, isActive, isPlaying, className = '' }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [webglSupported, setWebglSupported] = useState(true);

    // Color lerp refs (updated without triggering WebGL re-init)
    const fromColorsRef = useRef<[RgbTuple, RgbTuple, RgbTuple, RgbTuple]>(colors);
    const curColorsRef = useRef<[RgbTuple, RgbTuple, RgbTuple, RgbTuple]>(colors);
    const targetColorsRef = useRef<[RgbTuple, RgbTuple, RgbTuple, RgbTuple]>(colors);
    const lerpStartRef = useRef<number>(0);
    const isPlayingRef = useRef<boolean>(isPlaying);

    isPlayingRef.current = isPlaying;

    // Trigger 800ms smooth color interpolation whenever target palette changes
    useEffect(() => {
      fromColorsRef.current = curColorsRef.current.map((c) => [...c] as RgbTuple) as [
        RgbTuple,
        RgbTuple,
        RgbTuple,
        RgbTuple,
      ];
      targetColorsRef.current = colors;
      lerpStartRef.current = performance.now();
    }, [colors]);

    useEffect(() => {
      if (!isActive || !webglSupported) return;
      const canvas = canvasRef.current;
      if (!canvas) return;

      canvas.width = CANVAS_INTERNAL_RES;
      canvas.height = CANVAS_INTERNAL_RES;

      const gl =
        canvas.getContext('webgl', {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          powerPreference: 'low-power',
          preserveDrawingBuffer: false,
        }) ||
        (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);

      if (!gl) {
        setWebglSupported(false);
        return;
      }

      const vShader = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      const fShader = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!vShader || !fShader) {
        setWebglSupported(false);
        return;
      }

      const program = gl.createProgram();
      if (!program) {
        setWebglSupported(false);
        return;
      }

      gl.attachShader(program, vShader);
      gl.attachShader(program, fShader);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program);
        setWebglSupported(false);
        return;
      }

      gl.useProgram(program);

      const posBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      );

      const posLoc = gl.getAttribLocation(program, 'a_pos');
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      const uTimeLoc = gl.getUniformLocation(program, 'u_time');
      const uColorLocs = [
        gl.getUniformLocation(program, 'u_c0'),
        gl.getUniformLocation(program, 'u_c1'),
        gl.getUniformLocation(program, 'u_c2'),
        gl.getUniformLocation(program, 'u_c3'),
      ];

      gl.viewport(0, 0, CANVAS_INTERNAL_RES, CANVAS_INTERNAL_RES);

      let rafId: number | null = null;
      let elapsedSec = 0;
      let lastFrameAt = performance.now();

      const drawFrame = (now: number) => {
        if (document.hidden) {
          rafId = null;
          return;
        }

        const dt = Math.min(0.1, Math.max(0, (now - lastFrameAt) / 1000));
        lastFrameAt = now;
        // Gently slow drift when paused to save GPU while staying alive
        elapsedSec += dt * (isPlayingRef.current ? 1.0 : 0.25);

        // Ease-out cubic 800ms color lerp
        const rawT =
          lerpStartRef.current > 0
            ? Math.min(1, Math.max(0, (now - lerpStartRef.current) / COLOR_LERP_MS))
            : 1;
        const ease = 1 - Math.pow(1 - rawT, 3);

        const blended: [RgbTuple, RgbTuple, RgbTuple, RgbTuple] = [0, 1, 2, 3].map((idx) => {
          const a = fromColorsRef.current[idx];
          const b = targetColorsRef.current[idx];
          return [
            a[0] + (b[0] - a[0]) * ease,
            a[1] + (b[1] - a[1]) * ease,
            a[2] + (b[2] - a[2]) * ease,
          ] as RgbTuple;
        }) as [RgbTuple, RgbTuple, RgbTuple, RgbTuple];
        curColorsRef.current = blended;

        gl.uniform1f(uTimeLoc, elapsedSec);
        for (let i = 0; i < 4; i++) {
          const [r, g, b] = toNormRgb(blended[i]);
          gl.uniform3f(uColorLocs[i], r, g, b);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 6);

        rafId = window.requestAnimationFrame(drawFrame);
      };

      const startLoop = () => {
        if (rafId !== null || document.hidden) return;
        lastFrameAt = performance.now();
        rafId = window.requestAnimationFrame(drawFrame);
      };

      const stopLoop = () => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
      };

      const onVisibility = () => {
        if (document.hidden) {
          stopLoop();
        } else {
          startLoop();
        }
      };

      const onContextLost = (e: Event) => {
        e.preventDefault();
        stopLoop();
        setWebglSupported(false);
      };

      canvas.addEventListener('webglcontextlost', onContextLost);
      document.addEventListener('visibilitychange', onVisibility);
      startLoop();

      return () => {
        stopLoop();
        canvas.removeEventListener('webglcontextlost', onContextLost);
        document.removeEventListener('visibilitychange', onVisibility);
        gl.deleteBuffer(posBuffer);
        gl.deleteProgram(program);
        gl.deleteShader(vShader);
        gl.deleteShader(fShader);
      };
    }, [isActive, webglSupported]);

    if (!webglSupported) {
      const [c0, c1, c2] = colors;
      const fallbackBg = `radial-gradient(ellipse 75% 65% at 32% 30%, rgba(${c0[0]}, ${c0[1]}, ${c0[2]}, 0.58) 0%, rgba(${c1[0]}, ${c1[1]}, ${c1[2]}, 0.34) 45%, rgba(${c2[0]}, ${c2[1]}, ${c2[2]}, 0.14) 75%, rgba(10, 11, 12, 0) 100%)`;
      return (
        <div
          className={`mesh-gradient-fallback ${className}`}
          style={{ background: fallbackBg }}
          aria-hidden="true"
        />
      );
    }

    return (
      <canvas
        ref={canvasRef}
        className={`mesh-gradient-canvas ${className}`}
        aria-hidden="true"
      />
    );
  }
);
