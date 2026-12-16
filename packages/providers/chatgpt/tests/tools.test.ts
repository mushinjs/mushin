import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { packTools, unpackToolCall, UNSUPPORTED_HOSTED_TOOL_TYPES } from '../src/tools'

const tool = (name: string) => ({ name, description: 'Run ' + name, parameters: { type: 'object' } })
const longName = 'mcp__veryLongServerNameForKnowledgeSearch__veryLongToolActionNameForDocumentLookup'

describe('SIWC tool namespaces', () => {
  it('packs Fairy functions in one namespace and preserves literal names through 64 characters', () => {
    const tools = ['bots__delete', 'search_tools', 'fairy__delegate', 'A-1_'.repeat(16)].map(tool)
    const packed = packTools(tools)
    expect(packed.tools).toEqual([{
      type: 'namespace', name: 'mushin', description: 'Mushin actions and assistant tools',
      tools: tools.map((tool) => ({ type: 'function', ...tool, strict: false })),
    }])
    expect(packed.filteredHostedTools).toEqual([])
    expect(packTools().tools).toEqual([])
  })

  it('shortens long and invalid names reversibly, including tools only found in history', () => {
    const names = [longName, longName + '2', 'a tool.name/查询', 'a tool:name/查询']
    const packed = packTools(names.map(tool))
    const history = packTools()
    for (const name of names) {
      const wire = packed.toWireName(name)
      const digest = createHash('sha256').update(name).digest('hex').slice(0, 12)
      expect(wire).toBe(name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 51) + '_' + digest)
      expect(wire).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      expect(history.toWireName(name)).toBe(wire)
      expect(history.fromWireName(wire)).toBe(name)
      expect(packed.originalToWire.get(name)).toBe(wire)
      expect(packed.wireToOriginal.get(wire)).toBe(name)
    }
    expect(packed.wireToOriginal.size).toBe(names.length)
  })

  it('reserves literal names before assigning digests, regardless of definition order', () => {
    const literal = packTools().toWireName(longName)
    const packed = packTools([tool(longName), tool(literal)])
    const wire = packed.toWireName(longName)
    expect(packed.toWireName(literal)).toBe(literal)
    expect(wire).not.toBe(literal)
    expect(wire).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(packed.fromWireName(wire)).toBe(longName)
    expect(packTools([tool(literal), tool(longName)]).toWireName(longName)).toBe(wire)
  })

  it('filters hosted tools including unknown future types while retaining local MCP functions', () => {
    const hosted = [
      'file_search', 'code_interpreter', 'image_generation', 'tool_search', 'mcp', 'web_search',
      'web_search_2025_08_26', 'web_search_preview', 'web_search_preview_2025_03_11', 'computer',
      'computer_use_preview', 'local_shell', 'shell', 'apply_patch', 'programmatic_tool_calling',
    ]
    expect(UNSUPPORTED_HOSTED_TOOL_TYPES).toEqual(new Set(hosted))
    const types = [...hosted, 'future_hosted_tool']
    const unsupported = types.map((type) => ({ type, ...tool('hosted') }))
    expect(packTools(unsupported)).toMatchObject({ tools: [], filteredHostedTools: types })
    const packed = packTools([...unsupported, tool('mcp__docs__read'), { type: 'function', ...tool('mcp__docs__list') }])
    expect(packed.tools[0].tools.map((item) => item.name)).toEqual(['mcp__docs__read', 'mcp__docs__list'])
  })

  it('restores namespaced function calls and defaults missing arguments to an empty object', () => {
    const packed = packTools([tool(longName)])
    const wire = packed.toWireName(longName)
    for (const prefix of ['', 'mushin.', 'mushin/', 'mushin:']) {
      expect(unpackToolCall({ type: 'function_call', id: 'item1', call_id: 'c1', namespace: 'mushin', name: prefix + wire, arguments: '{"a":1}' }, packed))
        .toEqual({ id: 'c1', name: longName, arguments: '{"a":1}' })
    }
    expect(unpackToolCall({ call_id: 'c2', name: 'mushin.bots__list', arguments: '' }, packed))
      .toEqual({ id: 'c2', name: 'bots__list', arguments: '{}' })
    expect(packed.fromWireName(wire, 'other')).toBe(wire)
  })
})
