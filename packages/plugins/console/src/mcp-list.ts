import { MushinError, toJsonSchema, z } from '@mushinjs/core'

// MCP pagination happens after device filtering. Neither counts nor offsets can expose other bots.
const filters = z.strictObject({
  query: z.string().optional().describe('Match part of a name, ID or package.'),
  offset: z.number().int().nonnegative().optional().describe('Continue at nextOffset from the previous result.'),
  limit: z.number().int().positive().optional().describe('Return a page with items, total and nextOffset.'),
})
const pluginFilters = filters.extend({
  status: z.string().optional().describe('Filter by status, e.g. disabled or active.'),
  summary: z.boolean().optional().describe('Return only ID, package, version, enabled and status.'),
})
const lists = new Map([
  ['bots.list', filters], ['flows.list', filters], ['skills.list', filters], ['plugins.list', pluginFilters],
])
export const listSchemas = new Map([...lists].map(([name, schema]) => [name, toJsonSchema(schema)]))

export function listOptions(name: string, input: unknown): z.infer<typeof pluginFilters> | undefined {
  const schema = lists.get(name)
  if (!schema) return
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new MushinError('invalid_input', 'Use only the filters and pagination options shown for this list.')
  return parsed.data
}

export function listPage(rows: any[], options: z.infer<typeof pluginFilters>, maxChars: number) {
  const { query, status, summary, offset = 0, limit } = options
  const needle = query?.toLowerCase()
  if (needle) rows = rows.filter(row => (typeof row === 'string' ? [row] : [row.id, row.name, row.package])
    .some(value => value?.toLowerCase().includes(needle)))
  if (status) rows = rows.filter(row => row.status === status)
  if (summary) rows = rows.map(({ id, package: pkg, version, enabled, status }) => ({ id, package: pkg, version, enabled, status }))
  const items = []
  let size = 0
  for (const row of rows.slice(offset, limit ? offset + limit : undefined)) {
    size += JSON.stringify(row).length + 1
    if (items.length && size > maxChars - 100) break
    items.push(row)
  }
  if (options.offset === undefined && !limit && items.length === rows.length) return items
  const next = offset + items.length
  return { items, total: rows.length, nextOffset: next < rows.length ? next : null }
}
