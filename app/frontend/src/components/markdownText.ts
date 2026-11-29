import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

type MarkdownNode = {
  type: string
  children?: MarkdownNode[]
  position?: {
    start: { offset?: number }
    end: { offset?: number }
  }
}

const markdownParser = unified().use(remarkParse).use(remarkGfm)

export function normalizeFullWidthBoldMarkers(markdown: string) {
  if (!markdown.includes('＊＊')) return markdown

  // Full-width asterisks are not CommonMark delimiters, so normalize them before the renderer parses Markdown.
  const codeRanges: Array<{ start: number; end: number }> = []
  const visit = (node: MarkdownNode) => {
    if (node.type === 'code' || node.type === 'inlineCode') {
      const { start, end } = node.position ?? {}
      if (start?.offset !== undefined && end?.offset !== undefined) {
        codeRanges.push({ start: start.offset, end: end.offset })
      }
    }
    node.children?.forEach(visit)
  }
  visit(markdownParser.parse(markdown) as MarkdownNode)

  const replacements: Array<{ start: number; end: number; content: string }> = []
  for (const match of markdown.matchAll(/＊＊([\s\S]+?)＊＊/g)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    const escaped = (markdown.slice(0, start).match(/\\+$/)?.[0].length ?? 0) % 2 === 1
    const markerInCode = codeRanges.some(
      (range) =>
        (start >= range.start && start < range.end) ||
        (end - 2 >= range.start && end - 2 < range.end),
    )
    if (!escaped && !markerInCode) replacements.push({ start, end, content: match[1] })
  }

  return replacements.reduceRight(
    (result, replacement) =>
      `${result.slice(0, replacement.start)}**${replacement.content}**${result.slice(replacement.end)}`,
    markdown,
  )
}
