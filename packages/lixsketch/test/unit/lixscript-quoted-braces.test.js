import { describe, expect, it } from 'vitest'
import { parseLixScript } from '../../src/core/LixScriptParser.js'
import { compileLixScript } from '../../src/mcp/lixscript.js'
import { applyScenePatch, createEmptyScene } from '../../src/mcp/scene.js'

describe('LixScript quoted block delimiters (#510)', () => {
  it.each([
    '"Hello } world"',
    "'Hello } world'",
    '"Hello { world }"',
    String.raw`"He said \"} hello\""`,
    String.raw`'It\'s } fine'`,
    String.raw`"path\\}tail"`,
    '"Hello }; still, text"',
  ])('preserves %s and following properties in inline and multiline blocks', (quoted) => {
    const inline = parseLixScript(`text note at 10, 20 { content: ${quoted}, fontSize: 24 }`)
    const multiline = parseLixScript(`text note at 10, 20 {\ncontent: ${quoted}\nfontSize: 24\n}`)
    expect(inline.errors).toEqual([])
    expect(multiline.errors).toEqual([])
    expect(inline.shapes[0].props).toEqual({ content: quoted.slice(1, -1), fontSize: 24 })
    expect(inline.shapes[0].props).toEqual(multiline.shapes[0].props)
  })

  it('leaves the next declaration intact', () => {
    const parsed = parseLixScript('text note at 10, 20 { content: "Hello } world", fontSize: 24 }\nrect card at 40, 50 size 60x70 { label: "Next" }')
    expect(parsed.errors).toEqual([])
    expect(parsed.shapes.map((shape) => shape.id)).toEqual(['note', 'card'])
    expect(parsed.shapes[1].props).toEqual({ label: 'Next' })
  })

  it('does not treat an apostrophe in an unquoted word as a string opener', () => {
    const parsed = parseLixScript("text note at 10, 20 { content: don't stop, fontSize: 24 }")
    expect(parsed.errors).toEqual([])
    expect(parsed.shapes[0].props).toEqual({ content: "don't stop", fontSize: 24 })
  })

  it('preserves inline text and font size through compilation and scene application', () => {
    const compiled = compileLixScript('text note at 10, 20 { content: "Hello } world", fontSize: 24 }')
    expect(compiled.shapes.find((shape) => shape.type === 'text')).toMatchObject({ text: 'Hello } world', fontSize: 24 })
    const { scene } = applyScenePatch(createEmptyScene(), compiled.operations)
    expect(scene.shapes.find((shape) => shape.type === 'text')).toMatchObject({ mcpText: 'Hello } world', mcpFontSize: 24 })
  })
})
