// Tools for an AI seat on any platform, phones included: `@schady4/quorum/tools`.
// Kept out of ./native so an app only loads MCP when someone uses it. No Node.

export { ToolGate, printable } from "./mcp/host.js";
export type { Approver, Permission, ToolGateOptions, ToolRecord, ToolRequest } from "./mcp/host.js";
export { createFileTools, TreeFiles } from "./mcp/filetools.js";
export type { FileNode, FileSource } from "./mcp/filetools.js";
export { nameService, SERVICES, signIn } from "./mcp/signin.js";
export type { BrowserTrip, SavedSignIn, SignInOptions, SignInStore } from "./mcp/signin.js";
export { answerInRoom, answerWithTools, TOOL_RULES } from "./agent/toolloop.js";
export type { ToolSource } from "./agent/toolloop.js";
export { RECENT_MESSAGES } from "./agent/history.js";
export { readChat, withQuote } from "./core/chat.js";
export type { ChatLine } from "./core/chat.js";
export { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
