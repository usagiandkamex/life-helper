type MarkdownNode = {
  type: string
  value?: string
  children?: MarkdownNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

type Marker = {
  value: '**' | '＊＊'
  start: number
  end: number
  escaped?: boolean
}

function findMarkers(value: string): Marker[] {
  const markers: Marker[] = []
  for (let index = 0; index < value.length; ) {
    const marker = value.startsWith('＊＊', index)
      ? '＊＊'
      : value.startsWith('**', index)
        ? '**'
        : undefined
    if (!marker) {
      index++
      continue
    }

    markers.push({ value: marker, start: index, end: index + marker.length })
    index += marker.length
  }
  return markers
}

function transformTextNode(node: MarkdownNode, source: string): MarkdownNode[] {
  if (!node.value) return [node]

  const { start, end } = node.position ?? {}
  if (start?.offset === undefined || end?.offset === undefined) return [node]

  const startOffset = start.offset
  const rawMarkers = findMarkers(source.slice(startOffset, end.offset))
  const markers = findMarkers(node.value)
  if (
    markers.length !== rawMarkers.length ||
    markers.some((marker, index) => marker.value !== rawMarkers[index].value)
  ) {
    return [node]
  }

  markers.forEach((marker, index) => {
    const rawStart = rawMarkers[index].start
    let backslashes = 0
    for (let cursor = rawStart - 1; cursor >= 0 && source[startOffset + cursor] === '\\'; cursor--) {
      backslashes++
    }
    marker.escaped = backslashes % 2 === 1
  })

  const nodes: MarkdownNode[] = []
  let position = 0
  for (let index = 0; index < markers.length; ) {
    const opener = markers[index]
    if (opener.escaped) {
      index++
      continue
    }

    const closerIndex = markers.findIndex(
      (marker, candidate) =>
        candidate > index &&
        !marker.escaped &&
        marker.value === opener.value &&
        marker.start > opener.end,
    )
    if (closerIndex === -1) {
      index++
      continue
    }

    const closer = markers[closerIndex]
    if (opener.start > position) nodes.push({ type: 'text', value: node.value.slice(position, opener.start) })
    nodes.push({
      type: 'strong',
      children: [{ type: 'text', value: node.value.slice(opener.end, closer.start) }],
    })
    position = closer.end
    index = closerIndex + 1
  }

  if (!nodes.length) return [node]
  if (position < node.value.length) nodes.push({ type: 'text', value: node.value.slice(position) })
  return nodes
}

export function remarkBoldMarkers() {
  return (tree: MarkdownNode, file: { value?: string | Uint8Array }) => {
    if (typeof file.value !== 'string') return
    const source = file.value

    const visit = (node: MarkdownNode) => {
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type === 'text') return transformTextNode(child, source)
        visit(child)
        return child
      })
    }

    visit(tree)
  }
}
