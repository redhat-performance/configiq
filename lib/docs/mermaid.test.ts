// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import mermaid from 'mermaid'
import { describe, expect, it } from 'vitest'

/**
 * Every mermaid diagram in a Markdown file must parse.
 *
 * GitHub renders these blocks and shows "Unable to render rich display" for a
 * syntax error, so a broken diagram is only found by whoever opens the page.
 * Parsing them here uses the same grammar the renderer does.
 */

const root = path.resolve(__dirname, '../..')
const skipped = new Set(['node_modules', '.git', '.next', '.venv', 'dist', 'build', 'coverage'])

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) {
      return skipped.has(entry.name) ? [] : markdownFiles(path.join(dir, entry.name))
    }
    return entry.name.endsWith('.md') ? [path.join(dir, entry.name)] : []
  })
}

interface Diagram {
  file: string
  line: number
  source: string
}

function diagrams(): Diagram[] {
  const found: Diagram[] = []
  for (const file of markdownFiles(root)) {
    const text = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n')
    for (const match of text.matchAll(/^[ \t]*```mermaid[ \t]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)) {
      found.push({
        file: path.relative(root, file),
        line: text.slice(0, match.index).split('\n').length + 1,
        source: match[1],
      })
    }
  }
  return found
}

const all = diagrams()

describe('mermaid diagrams in Markdown', () => {
  it('finds the diagrams it is meant to check', () => {
    expect(all.length).toBeGreaterThan(0)
  })

  it('rejects the statement terminator that broke a sequence note', async () => {
    // A `;` ends a statement, so the text after it is parsed as a new one.
    const source = 'sequenceDiagram\n  participant A\n  participant B\n  Note over A,B: one;<br/>two\n'
    await expect(mermaid.parse(source)).rejects.toThrow()
  })

  it.each(all.map(d => [`${d.file}:${d.line}`, d] as const))('parses %s', async (_name, diagram) => {
    await expect(mermaid.parse(diagram.source)).resolves.toBeTruthy()
  })
})
