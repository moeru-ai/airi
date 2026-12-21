/**
 * The server checks this capability on the document routes and the account change feed.
 * Version 2 preserves pauses and applies permanent erasures before merging offline edits.
 */
export const MEMORY_PROTOCOL_VERSION = '2'
export const MEMORY_PROTOCOL_HEADERS = { 'X-AIRI-Memory-Protocol': MEMORY_PROTOCOL_VERSION } as const
