// Make a finding body's images survive the Tiptap → markdown conversion the
// read tools do. Konsulto stores an image as a block `s3Image` node, which the
// converter drops inside list items and renders with its attrs dumped into the
// title elsewhere. Rewriting each one as a paragraph holding the literal
// markdown gives a clean `![caption](<image ref>)` line at any depth — one the
// agent can read, and paste back unchanged into konsulto_replace_section to
// keep the screenshot.

type Node = { type?: string; attrs?: Record<string, any>; content?: Node[]; [k: string]: any };

export function withReadableImages<T extends Node | null | undefined>(node: T): T {
  if (!node || typeof node !== 'object') return node;
  if (node.type === 's3Image') {
    // Brackets/newlines would break the markdown image syntax.
    const caption = String(node.attrs?.caption ?? node.attrs?.alt ?? '')
      .replace(/[\[\]]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const src = String(node.attrs?.src ?? '');
    return {
      type: 'paragraph',
      content: [{ type: 'text', text: `![${caption}](${src})` }],
    } as unknown as T;
  }
  if (!Array.isArray(node.content)) return node;
  return { ...node, content: node.content.map((c) => withReadableImages(c)) } as T;
}
