import {
  array,
  boolean,
  check,
  integer,
  maxLength,
  maxValue,
  minLength,
  minValue,
  object,
  optional,
  picklist,
  pipe,
  record,
  regex,
  string,
  transform,
  trim,
  unknown,
  url,
} from 'valibot'

const TOOLKIT_SLUG_PATTERN = /^[a-z0-9][\w-]{0,63}$/i
const TOOL_SLUG_PATTERN = /^[a-z0-9][\w-]{0,127}$/i

function isHttpOrHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }
  catch {
    return false
  }
}

export const ToolkitSlugSchema = pipe(
  string(),
  trim(),
  regex(TOOLKIT_SLUG_PATTERN, 'toolkit must be a valid slug'),
  transform(value => value.toLowerCase()),
)

export const ListToolkitsQuerySchema = object({
  search: optional(pipe(string(), trim(), maxLength(120))),
  connectedOnly: optional(pipe(
    string(),
    picklist(['true', 'false']),
    transform(value => value === 'true'),
  )),
  toolkits: optional(pipe(
    string(),
    transform(raw => raw.split(',').map(item => item.trim().toLowerCase()).filter(Boolean)),
    array(ToolkitSlugSchema),
    maxLength(50),
  )),
  limit: optional(pipe(
    string(),
    transform(raw => Number(raw)),
    integer(),
    minValue(1),
    maxValue(100),
  )),
  cursor: optional(pipe(string(), trim(), maxLength(512))),
})

export const InitiateConnectionBodySchema = object({
  toolkit: ToolkitSlugSchema,
  callbackUrl: optional(pipe(
    string(),
    trim(),
    url('callbackUrl must be a valid URL'),
    check(isHttpOrHttpsUrl, 'callbackUrl must use http or https'),
  )),
})

export const SearchToolsBodySchema = object({
  query: pipe(string(), trim(), minLength(1), maxLength(500)),
  toolkits: optional(pipe(array(ToolkitSlugSchema), maxLength(25))),
})

export const ExecuteToolBodySchema = object({
  toolSlug: pipe(string(), trim(), regex(TOOL_SLUG_PATTERN, 'toolSlug must be a valid slug')),
  arguments: optional(record(string(), unknown()), {}),
})

export const UpsertComposioSettingsBodySchema = object({
  enabled: boolean(),
  preferredSource: picklist(['cloud', 'local']),
  toolkitSourceOverrides: record(ToolkitSlugSchema, picklist(['cloud', 'local'])),
  disabledToolkits: pipe(array(ToolkitSlugSchema), maxLength(200)),
  localApiKey: optional(pipe(string(), maxLength(512))),
  localBaseUrl: optional(pipe(
    string(),
    trim(),
    check(value => value.length === 0 || isHttpOrHttpsUrl(value), 'localBaseUrl must use http or https'),
    maxLength(512),
  )),
  localUserId: optional(pipe(string(), trim(), maxLength(128))),
})
