# @elixpo/lixeditor

A rich WYSIWYG block editor and renderer built on [BlockNote](https://blocknotejs.org) — with LaTeX equations, Mermaid diagrams, syntax-highlighted code blocks, and more.

## Install

```bash
npm install @elixpo/lixeditor @blocknote/core @blocknote/react @blocknote/mantine
```

## Quick Start

```jsx
import { LixEditor, LixPreview, LixThemeProvider } from '@elixpo/lixeditor';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import '@elixpo/lixeditor/styles';

function App() {
  const [blocks, setBlocks] = useState(null);

  return (
    <LixThemeProvider defaultTheme="dark">
      {/* Editor */}
      <LixEditor
        initialContent={blocks}
        onChange={(editor) => setBlocks(editor.getBlocks())}
        features={{
          equations: true,
          mermaid: true,
          codeHighlighting: true,
          tableOfContents: true,
          linkPreview: true,
        }}
        placeholder="Start writing..."
      />

      {/* Preview / Reader */}
      <LixPreview blocks={blocks} />
    </LixThemeProvider>
  );
}
```

The stylesheet import continues to include KaTeX automatically. LixEditor
reuses the fonts from its installed `katex` dependency instead of shipping a
duplicate copy inside the editor package.

## Features

| Feature | Default | Description |
|---------|---------|-------------|
| `equations` | `true` | Block & inline LaTeX via KaTeX |
| `mermaid` | `true` | Mermaid diagram blocks (flowchart, sequence, etc.) |
| `codeHighlighting` | `true` | Shiki syntax highlighting with 30+ languages |
| `tableOfContents` | `true` | Auto-generated TOC block |
| `images` | `true` | Image blocks with upload, embed, captions |
| `buttons` | `true` | Interactive button blocks |
| `pdf` | `true` | PDF embed blocks |
| `dates` | `true` | Inline date picker chips |
| `linkPreview` | `true` | OG metadata tooltip on link hover |
| `markdownLinks` | `true` | Auto-convert `[text](url)` to links |

## Extending

### Custom Block Specs

```jsx
<LixEditor
  extraBlockSpecs={[
    { type: 'myBlock', spec: MyCustomBlockSpec({}) }
  ]}
  extraInlineSpecs={[
    { type: 'myInline', spec: MyInlineSpec }
  ]}
  slashMenuItems={[
    { title: 'My Block', group: 'Custom', onItemClick: (editor) => { ... } }
  ]}
/>
```

### Theming

Override CSS variables to customize colors:

```css
:root {
  --lix-accent: #e040fb;
  --lix-bg-app: #fafafa;
  --lix-font-body: 'Inter', sans-serif;
}
```

### Using Individual Blocks

```jsx
import { BlockEquation, MermaidBlock, InlineEquation } from '@elixpo/lixeditor';
import { BlockNoteSchema, defaultBlockSpecs } from '@blocknote/core';

const schema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    blockEquation: BlockEquation({}),
    mermaidBlock: MermaidBlock({}),
  },
});
```

## API Reference

### `<LixEditor />`

| Prop | Type | Default | Description |
|------|------|---------|-------------|
| `initialContent` | `LixBlock[] \| string \| null` | `undefined` | Initial BlockNote document (array of blocks or JSON string) |
| `onChange` | `(editor) => void` | `undefined` | Called on content change |
| `onReady` | `() => void` | `undefined` | Called once when the editor is ready |
| `features` | `LixFeatures` | `{}` (all enabled) | Enable/disable editor features (`equations`, `mermaid`, `codeHighlighting`, `tableOfContents`, `images`, `buttons`, `pdf`, `dates`, `linkPreview`, `markdownLinks`) |
| `placeholder` | `string` | `"Type '/' for commands..."` | Editor placeholder text |
| `uploadFile` | `(file: File) => Promise<string>` | `undefined` | Host upload handler for pasted, dropped, or picked images; falls back to base64 data URLs when omitted (module-level alternative: `setImageUploader`) |
| `acceptImageTypes` | `string[]` | `['image/png', 'image/jpeg', 'image/gif', 'image/webp']` | Allowed image MIME types for uploads and the host image picker |
| `maxFileSizeBytes` | `number` | `0` (unlimited) | Maximum image file size in bytes before triggering `onUploadError` |
| `onUploadError` | `(err: Error, file: File) => void` | `undefined` | Called when an image upload fails or exceeds `maxFileSizeBytes` |
| `buttonDefaults` | `Partial<ButtonBlockProps>` | `undefined` | Default props applied to newly inserted button blocks |
| `variableSuggestions` | `string[]` | `undefined` | Merge-variable suggestions for inline variable chips |
| `editable` | `boolean` | `true` | Whether the editor is editable (`false` for read-only mode) |
| `linkPreviewEndpoint` | `string` | `undefined` | Endpoint URL for link hover previews |
| `imageInsert` | `'default' \| 'host'` | `'default'` | Image insertion UI mode; `'host'` hides the in-block Upload/Embed-URL card so images are inserted via `uploadFile` or `insertImage()` |
| `codeLanguages` | `Record<string, any>` | built-in map | Custom language map for code blocks (overrides defaults) |
| `extraBlockSpecs` | `any[]` | `[]` | Additional custom block specs |
| `extraInlineSpecs` | `any[]` | `[]` | Additional custom inline content specs |
| `slashMenuItems` | `any[]` | `[]` | Extra slash menu items |
| `collaboration` | `any` | `undefined` | Yjs collaboration config |
| `children` | `ReactNode` | `undefined` | Additional children rendered inside `BlockNoteView` |
| `ref` | `Ref<LixEditorHandle>` | `undefined` | Imperative handle exposing the editor methods below |

#### `LixEditorHandle` (`ref` methods)

| Method | Signature | Description |
|--------|-----------|-------------|
| `getDocument()` | `() => LixBlock[]` | Returns the current BlockNote document blocks |
| `getEditor()` | `() => any` | Returns the underlying BlockNote editor instance |
| `getBlocks()` | `() => LixBlock[]` | Alias for `getDocument()` |
| `getHTML()` | `() => string` | Returns email-safe HTML (bulletproof buttons, inline-styled images, `{{vars}}` round-trip) |
| `getHTMLLossy()` | `() => Promise<string>` | Returns BlockNote's lossy editor-DOM HTML (must be awaited) |
| `getMarkdown()` | `() => Promise<string>` | Returns Markdown export (must be awaited) |
| `insertImage(url, opts?)` | `(url: string, opts?: { alt?: string; align?: 'left' \| 'center' \| 'right'; name?: string }) => void` | Inserts an image block with the given URL |

### `<LixPreview />`

| Prop | Type | Default | Description |
|------|------|---------|-------------|
| `blocks` | `LixBlock[] \| string \| null` | `undefined` | BlockNote document to render |
| `html` | `string` | `undefined` | Fallback raw HTML (used when `blocks` is not provided) |
| `features` | `LixFeatures` | `{}` (all enabled) | Enable/disable post-processing features |
| `className` | `string` | `''` | Additional CSS class for the preview container |

### `<LixThemeProvider />`

| Prop | Type | Default | Description |
|------|------|---------|-------------|
| `theme` | `'light' \| 'dark'` | `undefined` | Controlled theme; when set, ignores `defaultTheme` and `storageKey` |
| `onThemeChange` | `(theme: 'light' \| 'dark') => void` | `undefined` | Called by `setTheme` / `toggleTheme` in controlled mode |
| `defaultTheme` | `'light' \| 'dark'` | `'light'` | Initial theme in uncontrolled mode |
| `storageKey` | `string \| null` | `'lixeditor_theme'` | `localStorage` key for persistence, or `null` to disable |
| `children` | `ReactNode` | `undefined` | App content wrapped by the theme provider |

## License

MIT
