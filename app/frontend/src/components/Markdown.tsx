import { useEffect, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

type MarkdownNode = {
  type: string
  value?: string
  children?: MarkdownNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

function remarkBoldMarkers() {
  return (tree: MarkdownNode, file: { value?: string | Uint8Array }) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type !== 'text' || !child.value) {
          visit(child)
          return child
        }

        const nodes: MarkdownNode[] = []
        const { start, end } = child.position ?? {}
        const source =
          typeof file.value === 'string' && start?.offset !== undefined && end?.offset !== undefined
            ? file.value.slice(start.offset, end.offset)
            : undefined
        const allowAscii = source === child.value
        const pattern = allowAscii ? /＊＊([\s\S]+?)＊＊|\*\*([\s\S]+?)\*\*/g : /＊＊([\s\S]+?)＊＊/g
        let position = 0
        for (const match of child.value.matchAll(pattern)) {
          const start = match.index ?? 0
          if (start > position) nodes.push({ type: 'text', value: child.value.slice(position, start) })
          nodes.push({ type: 'strong', children: [{ type: 'text', value: match[2] ?? match[1] }] })
          position = start + match[0].length
        }
        if (!nodes.length) return child
        if (position < child.value.length) nodes.push({ type: 'text', value: child.value.slice(position) })
        return nodes
      })
    }
    visit(tree)
  }
}

// Answers often end with something to copy (a command, a snippet), so every code block gets a copy button.
function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null)
  const [state, setState] = useState<'' | 'copied' | 'failed'>('')
  useEffect(() => {
    if (!state) return
    const timer = window.setTimeout(() => setState(''), 2000)
    return () => window.clearTimeout(timer)
  }, [state])
  const copy = async () => {
    try {
      // The clipboard needs a secure context (https or localhost); where it is refused, the button says so.
      await navigator.clipboard.writeText(ref.current?.textContent ?? '')
      setState('copied')
    } catch {
      setState('failed')
    }
  }
  return (
    <div className="code-block">
      <button type="button" className="button small copy-code" onClick={copy}>
        {state === 'copied' ? 'コピーしました' : state === 'failed' ? 'コピーできませんでした' : 'コピー'}
      </button>
      <pre ref={ref}>{children}</pre>
    </div>
  )
}

// react-markdown does not render raw HTML by default, which keeps model output and file contents inert.
export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBoldMarkers]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer nofollow">
              {children}
            </a>
          ),
          // Results often come back as a table; wrapping it keeps a wide table scrollable instead of breaking the layout.
          table: ({ children }) => (
            <div className="table-wrap">
              <table>{children}</table>
            </div>
          ),
          // Fenced code blocks only: inline code stays a plain <code> without a button.
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

// short is for the chat toolbar: it is always on screen, so it has to fit in one or two lines on a phone.
export function Disclaimer({ short = false }: { short?: boolean }) {
  return (
    <p className="disclaimer">
      {short
        ? 'お金に関する結果は目安で、専門家の助言や投資助言ではありません'
        : 'お金に関する結果は目安です。専門家（税理士・FP）の助言や投資助言ではありません。最終的な判断は公式の情報や専門家に確認してください。'}
    </p>
  )
}
