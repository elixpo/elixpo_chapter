'use client'

import { useEffect, useRef } from 'react'

/*
 * A slowly drifting pixel-art field, in the spirit of the pixel panda logo:
 * dithered peach and lilac "clouds" with a few coral highlights, drawn at
 * one pixel per 6x6 screen pixels and scaled up with hard edges.
 * Kept deliberately light:
 *  - renders at a fraction of the CSS size (default 1/6) and is upscaled;
 *  - capped at 30 frames per second;
 *  - pauses when scrolled out of view or when the tab is hidden;
 *  - draws a single still frame for prefers-reduced-motion;
 *  - without WebGL the canvas stays empty and the CSS gradient behind it shows.
 */

const VERTEX = `attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}`

const FRAGMENT = `precision mediump float;
uniform vec2 r;uniform float t;uniform vec3 a;uniform vec3 b;uniform vec3 c;
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float v=0.,s=.5;for(int k=0;k<4;k++){v+=s*n(p);p*=2.02;s*=.5;}return v;}
float b2(vec2 p){p=floor(p);return fract(dot(p,vec2(.5,p.y*.75)));}
float b4(vec2 p){return b2(.5*p)*.25+b2(p);}
void main(){vec2 px=gl_FragCoord.xy;vec2 uv=px/r;vec2 q=uv*vec2(r.x/r.y,1.)*2.2;
float w=fbm(q+vec2(t*.04,-t*.025));
float v=fbm(q*1.6+w*1.4+vec2(-t*.02,t*.03));
float top=smoothstep(.05,.9,uv.y);
float x=v*1.25*top+(b4(px)-.5)*.22-.18;
float lv=floor(clamp(x,0.,.999)*4.);
vec3 col=lv<1.5?a:(lv<2.5?b:c);
float alpha=lv<.5?0.:(lv<1.5?.4:(lv<2.5?.45:.5));
gl_FragColor=vec4(col,alpha);}`

function rgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.replace('#', ''), 16)
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
}

export function ShaderBackdrop({ colors = ['#ffe6dc', '#e9e0ff', '#ff9b84'], scale = 1 / 6, className = '' }: {
  colors?: [string, string, string]
  scale?: number
  className?: string
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const palette = colors.join(',')

  useEffect(() => {
    const element = canvas.current
    const gl = element?.getContext('webgl', { alpha: true, antialias: false, depth: false, powerPreference: 'low-power', premultipliedAlpha: false })
    if (!element || !gl) return

    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      return shader
    }
    const program = gl.createProgram()!
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX))
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return
    gl.useProgram(program)
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    const position = gl.getAttribLocation(program, 'p')
    gl.enableVertexAttribArray(position)
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    const uniform = (name: string) => gl.getUniformLocation(program, name)
    const [ua, ub, uc] = palette.split(',').map(rgb)
    gl.uniform3fv(uniform('a'), ua)
    gl.uniform3fv(uniform('b'), ub)
    gl.uniform3fv(uniform('c'), uc)
    const resolution = uniform('r')
    const time = uniform('t')

    const resize = () => {
      const width = Math.max(1, Math.round(element.clientWidth * scale))
      const height = Math.max(1, Math.round(element.clientHeight * scale))
      if (element.width !== width || element.height !== height) {
        element.width = width
        element.height = height
        gl.viewport(0, 0, width, height)
      }
      gl.uniform2f(resolution, width, height)
    }
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let frame = 0
    let visible = true
    let last = 0
    const started = performance.now()
    const draw = (now: number) => {
      frame = 0
      if (now - last >= 33) {
        last = now
        resize()
        gl.uniform1f(time, still ? 12 : (now - started) / 1000)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      }
      if (!still && visible && !document.hidden) frame = requestAnimationFrame(draw)
    }
    const start = () => { if (!frame) frame = requestAnimationFrame(draw) }
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) start() })
    observer.observe(element)
    const onVisibility = () => { if (!document.hidden) start() }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('resize', start)
    start()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('resize', start)
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
    }
  }, [palette, scale])

  return <canvas ref={canvas} className={`shader-backdrop ${className}`} aria-hidden="true" />
}
