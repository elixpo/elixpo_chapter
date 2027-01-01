import { describe, expect, it } from 'vitest'
import { isSafeHref, sanitizeSvgTree } from '../../src/core/SafeMarkup.js'

// Minimal element stub with the DOM surface the sanitizer uses.
function el(name, attrs = {}, children = []) {
  const map = new Map(Object.entries(attrs))
  const node = {
    localName: name,
    parentNode: null,
    children: [],
    get attributes() { return Array.from(map.keys(), (n) => ({ name: n })) },
    getAttribute: (n) => (map.has(n) ? map.get(n) : null),
    removeAttribute: (n) => { map.delete(n) },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1) },
    attrs: map,
  }
  for (const child of children) { child.parentNode = node; node.children.push(child) }
  return node
}

const names = (node) => node.children.map((c) => c.localName)

describe('sanitizeSvgTree', () => {
  it('removes the reported <image onerror> payload but keeps the shape', () => {
    // From GHSA-3j43-x4cx-96x4: a text shape carrying an onerror handler.
    const image = el('image', { href: 'x', onerror: 'alert(localStorage.getItem("lixsketch-auth"))' })
    const root = el('g', {}, [el('text', {}, []), image])
    expect(sanitizeSvgTree(root)).toBe(root)
    expect(names(root)).toEqual(['text', 'image'])
    expect(image.attrs.has('onerror')).toBe(false)
  })

  it('strips every on* handler, in any case, at any depth', () => {
    const deep = el('rect', { onclick: 'x()', OnMouseOver: 'y()', width: '10' })
    const root = el('g', { onload: 'z()' }, [el('g', {}, [deep])])
    sanitizeSvgTree(root)
    expect([...root.attrs.keys()]).toEqual([])
    expect([...deep.attrs.keys()]).toEqual(['width'])
  })

  it('removes script, foreignObject, iframe and SMIL animation subtrees', () => {
    const root = el('g', {}, [
      el('script', {}, []),
      el('foreignObject', {}, [el('iframe', { src: 'https://evil.test' })]),
      el('animate', { attributeName: 'href', to: 'javascript:alert(1)' }),
      el('set', { attributeName: 'href', to: 'javascript:alert(1)' }),
      el('text', {}, []),
    ])
    sanitizeSvgTree(root)
    expect(names(root)).toEqual(['text'])
  })

  it('refuses a blocked root element', () => {
    expect(sanitizeSvgTree(el('script'))).toBeNull()
    expect(sanitizeSvgTree(null)).toBeNull()
  })

  it('drops javascript: URLs, including obfuscated ones, from links and any attribute', () => {
    const a = el('a', { href: ' java\tscript:alert(1)' })
    const b = el('a', { 'xlink:href': 'JAVASCRIPT:alert(1)' })
    const c = el('rect', { filter: 'javascript:alert(1)', style: 'fill:red' })
    const d = el('rect', { style: 'background:url(javascript:alert(1))' })
    sanitizeSvgTree(el('g', {}, [a, b, c, d]))
    expect(a.attrs.has('href')).toBe(false)
    expect(b.attrs.has('xlink:href')).toBe(false)
    expect(c.attrs.has('filter')).toBe(false)
    expect(c.getAttribute('style')).toBe('fill:red')
    expect(d.attrs.has('style')).toBe(false)
  })

  it('keeps everything a normal text, code or icon shape uses', () => {
    const tspan = el('tspan', { x: '0', dy: '1.2em', fill: '#1e1e1e', 'data-line': '1' })
    const grad = el('linearGradient', { id: 'g1' }, [el('stop', { offset: '0', 'stop-color': '#fff' })])
    const root = el('g', { 'data-type': 'text-group', transform: 'translate(10 20)', class: 'shape' }, [
      el('defs', {}, [grad]),
      el('rect', { width: '10', height: '10', fill: 'url(#g1)', style: 'pointer-events: all;' }),
      el('text', { 'font-family': 'lixFont', 'text-anchor': 'start' }, [tspan]),
      el('use', { href: '#g1' }),
      el('image', { href: 'https://res.cloudinary.com/elixpo/image/upload/x.png' }),
    ])
    sanitizeSvgTree(root)
    expect(names(root)).toEqual(['defs', 'rect', 'text', 'use', 'image'])
    expect(root.getAttribute('transform')).toBe('translate(10 20)')
    expect(tspan.getAttribute('data-line')).toBe('1')
    expect(root.children[3].getAttribute('href')).toBe('#g1')
    expect(root.children[4].getAttribute('href')).toContain('cloudinary')
  })
})

describe('isSafeHref', () => {
  it('allows fragment, http(s) and image data URLs only', () => {
    for (const ok of ['#id', '', 'https://x.test/a.png', 'http://x.test', 'data:image/png;base64,AA', 'data:image/svg+xml,%3Csvg%3E']) {
      expect(isSafeHref(ok), ok).toBe(true)
    }
    for (const bad of ['javascript:alert(1)', 'data:text/html,<script>', 'vbscript:x', 'file:///etc/passwd']) {
      expect(isSafeHref(bad), bad).toBe(false)
    }
  })

  it('limits <use> to same-document references', () => {
    expect(isSafeHref('#icon', 'use')).toBe(true)
    expect(isSafeHref('https://evil.test/sprite.svg#x', 'use')).toBe(false)
  })
})
