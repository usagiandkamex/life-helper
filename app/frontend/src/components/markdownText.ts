import { decodeNamedCharacterReference } from 'decode-named-character-reference'
import { decodeNumericCharacterReference } from 'micromark-util-decode-numeric-character-reference'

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

function isEscaped(source: string, offset: number): boolean {
  let backslashes = 0
  for (let cursor = offset - 1; cursor >= 0 && source[cursor] === '\\'; cursor--) {
    backslashes++
  }
  return backslashes % 2 === 1
}

function decodeCharacterReference(
  raw: string,
  start: number,
  offset: number,
): { end: number; value: string } | undefined {
  const match = /^&(#(?:x|X)[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/.exec(raw.slice(start, offset))
  if (!match) return

  const reference = match[1]
  const value = reference.startsWith('#x') || reference.startsWith('#X')
    ? decodeNumericCharacterReference(reference.slice(2), 16)
    : reference.startsWith('#')
      ? decodeNumericCharacterReference(reference.slice(1), 10)
      : decodeNamedCharacterReference(reference)
  if (value === false) return

  return { end: start + match[0].length, value }
}

function sourceOffsetToTextOffset(raw: string, offset: number): number {
  let textOffset = 0
  for (let index = 0; index < offset; index++) {
    if (
      raw[index] === '\\' &&
      index + 1 < offset &&
      /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(raw[index + 1])
    ) {
      index++
      textOffset++
    } else {
      const characterReference =
        raw[index] === '&' ? decodeCharacterReference(raw, index, offset) : undefined
      if (characterReference) {
        index = characterReference.end - 1
        textOffset += characterReference.value.length
        continue
      }

      textOffset += raw.codePointAt(index)! > 0xffff ? 2 : 1
      if (raw.codePointAt(index)! > 0xffff) index++
    }
  }
  return textOffset
}

function splitTextNode(node: MarkdownNode, source: string): MarkdownNode[] {
  if (!node.value) return [node]

  const { start, end } = node.position ?? {}
  if (start?.offset === undefined || end?.offset === undefined) return [node]

  const raw = source.slice(start.offset, end.offset)
  const markers = findMarkers(raw)
    .filter((marker) => !isEscaped(source, start.offset! + marker.start))
    .map((marker) => {
      const textOffset = sourceOffsetToTextOffset(raw, marker.start)
      return { ...marker, start: textOffset, end: textOffset + marker.value.length }
    })
    .filter((marker) => node.value!.startsWith(marker.value, marker.start))

  if (!markers.length) return [node]

  const nodes: MarkdownNode[] = []
  let position = 0
  for (const marker of markers) {
    if (marker.start < position) continue
    if (marker.start > position) nodes.push({ type: 'text', value: node.value.slice(position, marker.start) })
    nodes.push({ type: 'boldMarker', value: marker.value })
    position = marker.end
  }
  if (position < node.value.length) nodes.push({ type: 'text', value: node.value.slice(position) })
  return nodes
}

function pairMarkers(children: MarkdownNode[]): MarkdownNode[] {
  const nodes: MarkdownNode[] = []
  for (let index = 0; index < children.length; index++) {
    const opener = children[index]
    if (opener.type !== 'boldMarker') {
      nodes.push(opener)
      continue
    }

    const closerIndex = children.findIndex(
      (child, candidate) =>
        candidate > index && child.type === 'boldMarker' && child.value === opener.value,
    )
    if (closerIndex === -1) {
      nodes.push({ type: 'text', value: opener.value })
      continue
    }

    nodes.push({
      type: 'strong',
      children: pairMarkers(children.slice(index + 1, closerIndex)),
    })
    index = closerIndex
  }
  return nodes
}

export function remarkBoldMarkers() {
  return (tree: MarkdownNode, file: { value?: string | Uint8Array }) => {
    if (typeof file.value !== 'string') return
    const source = file.value

    const visit = (node: MarkdownNode) => {
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type === 'text') return splitTextNode(child, source)
        visit(child)
        return child
      })
      node.children = pairMarkers(node.children)
    }

    visit(tree)
  }
}
