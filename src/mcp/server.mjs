#!/usr/bin/env node
/**
 * AssertGate Layer 2 MCP Server (stdio).
 *
 * STDOUT carries the MCP JSON-RPC protocol exclusively.
 * All diagnostics go to stderr.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createApp, toolSchema } from './app.mjs'
import { loadConfig } from './config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const defaultConfig = path.resolve(HERE, '..', '..', 'assertgate.config.json')
const configPath = process.env.ASSERTGATE_CONFIG ?? defaultConfig

const config = loadConfig(configPath)
const app = createApp(config)

const server = new Server(
  { name: 'assertgate', version: '0.1.0' },
  { capabilities: { tools: {} } }
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: app.tools.map(toolSchema),
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { text, isError } = await app.call(request.params.name, request.params.arguments ?? {})
  return { content: [{ type: 'text', text }], isError }
})

let closing = false
const shutdown = async () => {
  if (closing) return
  closing = true
  await app.close().catch(() => {})
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

const transport = new StdioServerTransport()
await server.connect(transport)
