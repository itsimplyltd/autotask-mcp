// Main MCP Server Implementation
// Handles the Model Context Protocol server setup and integration with Autotask
// Supports both local (env-based) and gateway (header-based) credential modes
//
// Serving is built on the v2 SDK's dual-era entries: one shared
// McpServerFactory feeds createMcpHandler (HTTP, modern 2026-07-28 envelope
// traffic natively + 2025-era traffic via the default stateless legacy
// fallback) and serveStdio (stdio, same factory, era pinned per connection).

import {
  createMcpHandler,
  Server,
  ProtocolError,
  ProtocolErrorCode,
  type McpHttpHandler,
  type McpServerFactory,
} from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';

import { createServer, IncomingMessage, ServerResponse, Server as HttpServer } from 'node:http';
import { AutotaskService } from '../services/autotask.service.js';
import { Logger } from '../utils/logger.js';
import { McpServerConfig } from '../types/mcp.js';
import { EnvironmentConfig, parseCredentialsFromHeaders, GatewayCredentials, getServerVersion } from '../utils/config.js';
import { isActingUserImpersonationEnabled } from '../services/impersonation-resolver.js';
import { AutotaskResourceHandler } from '../handlers/resource.handler.js';
import { AutotaskToolHandler } from '../handlers/tool.handler.js';
import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../handlers/tool.definitions.js';
import { registerPromptHandlers } from './prompts.js';
import { verifyS2sHeader } from './s2s-verify.js';
import {
  NonceCache,
  ReportRateLimiter,
  assertRequireSignedHeaders,
  effectiveMinVersion,
  handleGatewayRequest,
} from '../itsl/s2s-v3.js';

/** Audience cred-router passes for vendor 'autotask' (finishSignedProxyRequest aud defaults to the vendor id). */
const S2S_AUDIENCE = 'autotask';
/**
 * The legacy version this backend enforces today: v1 (t=..,v1=..) whenever
 * CONDUIT_S2S_SECRET is set. It has no v2 verifier and no env var to refuse v1.
 */
const S2S_FLOOR = 1;
const MIN_S2S_SECRET_LENGTH = 32;

/**
 * Headers cred-router sets on every proxied autotask request (credentialsForTier
 * + IMPERSONATION_HEADER) that this backend trusts as credential / identity /
 * impersonation. Present-but-unsigned fails the v3 check in report mode too.
 * x-api-url is NOT set by cred-router but IS read by parseCredentialsFromHeaders
 * as the Autotask base URL; listing it means a v3 request can never carry an
 * unsigned one (absent stays fine). Lower-case, exact, never an ingress-exempt name.
 */
export const REQUIRE_SIGNED_HEADERS = [
  'x-api-key',
  'x-api-secret',
  'x-integration-code',
  'x-impersonation-resource-id',
  'x-api-url',
];
assertRequireSignedHeaders(REQUIRE_SIGNED_HEADERS);

/** One per process: v3 nonces are single-use inside the skew window. */
const nonceCache = new NonceCache();
const reportRateLimiter = new ReportRateLimiter();
const failureLimiter = new ReportRateLimiter();

export class AutotaskMcpServer {
  private config: McpServerConfig;
  private autotaskService: AutotaskService;
  private resourceHandler: AutotaskResourceHandler;
  private toolHandler: AutotaskToolHandler;
  private logger: Logger;
  private envConfig: EnvironmentConfig | undefined;
  private httpServer?: HttpServer;
  private mcpHandler: McpHttpHandler | undefined;
  private stdioHandle: StdioServerHandle | undefined;
  private lazyLoading: boolean;

  constructor(config: McpServerConfig, logger: Logger, envConfig?: EnvironmentConfig) {
    this.logger = logger;
    this.config = config;
    this.envConfig = envConfig;

    // Initialize Autotask service
    this.autotaskService = new AutotaskService(config, logger);
    this.lazyLoading = envConfig?.lazyLoading ?? false;

    // Initialize handlers
    this.resourceHandler = new AutotaskResourceHandler(this.autotaskService, logger);
    this.toolHandler = new AutotaskToolHandler(this.autotaskService, logger, this.lazyLoading);
  }

  /**
   * The shared per-request/per-connection server factory consumed by every
   * serving entry (createMcpHandler for Node HTTP and Workers, serveStdio for
   * stdio). One factory backs both protocol eras, so the tool surface can
   * never drift between legacy (2025) and modern (2026-07-28) clients.
   *
   * In gateway mode, per-request credentials are read from the inbound HTTP
   * request's headers (ctx.requestInfo) — the exact same X-API-Key /
   * X-API-Secret / X-Integration-Code / X-API-Url contract as before. stdio
   * connections have no requestInfo and always use env-configured credentials.
   */
  public requestFactory(
    opts: {
      /**
       * Honor a per-request X-Impersonation-Resource-Id in env mode. Only safe
       * when the transport authenticates the caller first (the Node HTTP path
       * requires X-Gateway-S2S). The Cloudflare Worker has no such ingress
       * check, so it passes false and uses only the env default.
       */
      allowEnvImpersonationHeader?: boolean;
      /**
       * Trust X-Conduit-Acting-User-Email in gateway mode. Only true when this
       * transport verified X-Gateway-S2S before the factory runs (Node HTTP
       * with a usable CONDUIT_S2S_SECRET). Default false: the Worker and an
       * insecure-dev listener never act on a caller-supplied email.
       */
      trustActingUserEmail?: boolean;
    } = {}
  ): McpServerFactory {
    const isGatewayMode = this.envConfig?.auth?.mode === 'gateway';
    const allowEnvImpersonationHeader = opts.allowEnvImpersonationHeader ?? true;
    const trustActingUserEmail = opts.trustActingUserEmail ?? false;
    return (ctx) => {
      let credentials: GatewayCredentials | undefined;
      if (isGatewayMode && ctx.requestInfo) {
        credentials = parseCredentialsFromHeaders(
          Object.fromEntries(ctx.requestInfo.headers) as Record<string, string | undefined>,
          this.logger
        );
        // Acting-user impersonation is opt-in: either for every tenant
        // (AUTOTASK_IMPERSONATE_ACTING_USER) or per connection
        // (X-Autotask-Impersonate-Acting-User, set by Conduit from the
        // connection's stored settings). Conduit sends the email for every
        // user, and most tenants' API users can't impersonate, so defaulting
        // it on broke their note writes. Both are trusted only after S2S.
        const optedIn = isActingUserImpersonationEnabled() || credentials.impersonateActingUser === true;
        if (!trustActingUserEmail || !optedIn) delete credentials.actingUserEmail;
        delete credentials.impersonateActingUser;
      } else if (ctx.requestInfo && allowEnvImpersonationHeader) {
        // Env mode over HTTP: the server is bound to one tenant's env
        // credentials, so a per-request X-Impersonation-Resource-Id can safely
        // override AUTOTASK_IMPERSONATION_RESOURCE_ID for this request only.
        const impersonationResourceId = parseCredentialsFromHeaders(
          Object.fromEntries(ctx.requestInfo.headers) as Record<string, string | undefined>,
          this.logger
        ).impersonationResourceId;
        if (impersonationResourceId !== undefined) {
          return this.createRequestServer(this.envCredentialsWithImpersonation(impersonationResourceId));
        }
      }
      return this.createRequestServer(credentials);
    };
  }

  /**
   * Create a fresh MCP Server with all handlers registered.
   * Called per-request in HTTP (stateless) mode so each initialize gets a clean server.
   *
   * In gateway mode, per-request handlers are passed so each request is fully
   * isolated — no shared mutable state between concurrent requests.
   */
  private createFreshServer(
    perRequestToolHandler?: AutotaskToolHandler,
    perRequestResourceHandler?: AutotaskResourceHandler,
  ): Server {
    const server = new Server(
      {
        name: this.config.name,
        version: this.config.version,
      },
      {
        capabilities: {
          resources: {
            subscribe: false,
            listChanged: true
          },
          tools: {
            listChanged: true
          },
          prompts: {
            listChanged: false
          },
          extensions: {
            'io.modelcontextprotocol/ui': {}
          }
        },
        instructions: this.getServerInstructions()
      }
    );

    server.onerror = (error) => {
      this.logger.error('MCP Server error:', error);
    };

    server.oninitialized = () => {
      this.logger.info('MCP Server initialized and ready to serve requests');
    };

    const toolHandler = perRequestToolHandler ?? this.toolHandler;
    const resourceHandler = perRequestResourceHandler ?? this.resourceHandler;
    this.setupHandlers(server, toolHandler, resourceHandler);
    toolHandler.setServer(server);

    return server;
  }

  /**
   * Env-mode credentials with a per-request impersonation override. Never used
   * in gateway mode: there each request carries its own tenant's credentials,
   * and an env-level resource ID would belong to the wrong tenant.
   */
  private envCredentialsWithImpersonation(impersonationResourceId: number): GatewayCredentials {
    return {
      username: this.config.autotask.username,
      secret: this.config.autotask.secret,
      integrationCode: this.config.autotask.integrationCode,
      apiUrl: this.config.autotask.apiUrl,
      impersonationResourceId,
    };
  }

  /**
   * Build per-request service + handlers from gateway credentials.
   * Returns fully isolated instances that won't be affected by concurrent requests.
   */
  private buildPerRequestHandlers(credentials: GatewayCredentials): {
    toolHandler: AutotaskToolHandler;
    resourceHandler: AutotaskResourceHandler;
  } {
    const autotaskConfig: McpServerConfig['autotask'] = {};
    if (credentials.username) autotaskConfig.username = credentials.username;
    if (credentials.secret) autotaskConfig.secret = credentials.secret;
    if (credentials.integrationCode) autotaskConfig.integrationCode = credentials.integrationCode;
    if (credentials.apiUrl) autotaskConfig.apiUrl = credentials.apiUrl;
    if (credentials.impersonationResourceId) {
      autotaskConfig.impersonationResourceId = credentials.impersonationResourceId;
    } else if (credentials.actingUserEmail) {
      // An explicit resource ID wins; otherwise resolve the acting user's
      // resource by email, lazily, on the first write.
      autotaskConfig.actingUserEmail = credentials.actingUserEmail;
    }

    const requestConfig: McpServerConfig = {
      name: this.envConfig?.server?.name || 'autotask-mcp',
      version: getServerVersion(this.envConfig?.server?.version),
      autotask: autotaskConfig,
    };

    const service = new AutotaskService(requestConfig, this.logger);
    return {
      resourceHandler: new AutotaskResourceHandler(service, this.logger),
      toolHandler: new AutotaskToolHandler(service, this.logger, this.lazyLoading),
    };
  }

  /**
   * Build a fresh MCP `Server` for a single request, optionally bound to
   * per-request gateway credentials.
   *
   * This is the reuse seam for non-Node transports (e.g. the Cloudflare
   * Workers entrypoint in `worker.ts`), which cannot use the Node
   * `http.createServer` HTTP path but still need the exact same handler
   * wiring. When `credentials` carry a full username/secret/integrationCode
   * triple, an isolated per-request service + handlers are created; otherwise
   * the default (env-configured) handlers are used.
   */
  public createRequestServer(credentials?: GatewayCredentials): Server {
    if (
      credentials &&
      credentials.username &&
      credentials.secret &&
      credentials.integrationCode
    ) {
      const { toolHandler, resourceHandler } =
        this.buildPerRequestHandlers(credentials);
      return this.createFreshServer(toolHandler, resourceHandler);
    }
    return this.createFreshServer();
  }

  /**
   * Set up all MCP request handlers
   */
  private setupHandlers(
    server: Server,
    toolHandler: AutotaskToolHandler,
    resourceHandler: AutotaskResourceHandler,
  ): void {
    this.logger.info('Setting up MCP request handlers...');

    // List available resources
    server.setRequestHandler('resources/list', async () => {
      try {
        this.logger.debug('Handling list resources request');
        const resources = await resourceHandler.listResources();
        return { resources };
      } catch (error) {
        this.logger.error('Failed to list resources:', error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to list resources: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // Read a specific resource
    server.setRequestHandler('resources/read', async (request) => {
      try {
        this.logger.debug(`Handling read resource request for: ${request.params.uri}`);
        const content = await resourceHandler.readResource(request.params.uri);
        return { contents: [content] };
      } catch (error) {
        this.logger.error(`Failed to read resource ${request.params.uri}:`, error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to read resource: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // List available tools
    server.setRequestHandler('tools/list', async () => {
      try {
        this.logger.debug('Handling list tools request');
        const tools = await toolHandler.listTools();
        return { tools };
      } catch (error) {
        this.logger.error('Failed to list tools:', error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to list tools: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // Call a tool
    server.setRequestHandler('tools/call', async (request) => {
      try {
        this.logger.debug(`Handling tool call: ${request.params.name}`);
        const result = await toolHandler.callTool(
          request.params.name,
          request.params.arguments || {}
        );
        return {
          content: result.content,
          isError: result.isError,
          structuredContent: result.structuredContent
        };
      } catch (error) {
        this.logger.error(`Failed to call tool ${request.params.name}:`, error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to call tool: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // Register prompt handlers
    registerPromptHandlers(server);

    this.logger.info('MCP request handlers set up successfully');
  }

  /**
   * Start the MCP server with the configured transport
   */
  async start(): Promise<void> {
    const transportType = this.envConfig?.transport?.type || 'stdio';
    this.logger.info(`Starting Autotask MCP Server with ${transportType} transport...`);

    if (transportType === 'http') {
      await this.startHttpTransport();
    } else {
      await this.startStdioTransport();
    }
  }

  /**
   * Start with stdio transport (default)
   *
   * serveStdio owns the era decision for the connection: a classic 2025
   * `initialize` handshake pins a legacy-era instance, a modern opening pins
   * a 2026-07-28 instance — both built by the same factory.
   */
  private async startStdioTransport(): Promise<void> {
    this.stdioHandle = serveStdio(this.requestFactory(), {
      onerror: (error) => this.logger.error('MCP stdio serving error:', error),
    });
    this.logger.info('Autotask MCP Server started and connected to stdio transport');
  }

  /**
   * Listen address of the HTTP server. Undefined until the HTTP transport is listening.
   */
  boundHttpAddress(): { address: string; port: number } | undefined {
    const address = this.httpServer?.address();
    if (!address || typeof address === 'string') return undefined;
    return { address: address.address, port: address.port };
  }

  /**
   * Start with HTTP Streamable transport.
   * Refuses to start without a CONDUIT_S2S_SECRET of at least 32 characters.
   * In gateway mode, credentials are extracted from request headers on each
   * request and missing headers are rejected.
   */
  private async startHttpTransport(): Promise<void> {
    const port = this.envConfig?.transport?.port || 8080;
    const host = this.envConfig?.transport?.host || '0.0.0.0';
    const isGatewayMode = this.envConfig?.auth?.mode === 'gateway';

    // Boot check: HTTP mode never starts without the gateway S2S secret. An
    // empty secret used to mean "S2S disabled"; that is now a refusal to start.
    // The value is never logged, nor its length.
    const s2sSecret = process.env.CONDUIT_S2S_SECRET || '';
    if (s2sSecret.length < MIN_S2S_SECRET_LENGTH) {
      throw new Error(
        `Refusing to start HTTP server: CONDUIT_S2S_SECRET must be set to at least ${MIN_S2S_SECRET_LENGTH} characters`
      );
    }
    // Operator switch for the S2S v3 rollout, passed through raw: anything that
    // is not an integer 1..3 is treated as 3 by the verifier (a typo only tightens).
    const minVersion = Number(process.env.ITSL_S2S_MIN_VERSION ?? String(S2S_FLOOR));
    const effectiveMin = effectiveMinVersion(S2S_FLOOR, minVersion);
    this.logger.info(
      `S2S gateway auth: effective minimum version ${effectiveMin}, header rule ${effectiveMin === 3 ? 'enforced' : 'report mode'}`
    );

    // One dual-era handler for the process: modern (2026-07-28 envelope)
    // traffic is served natively; legacy 2025-era traffic is served by the
    // default stateless fallback ('stateless') — a fresh factory-built server
    // per request, exactly the per-request stateless idiom this server has
    // always used. Legacy GET/DELETE session operations answer 405 by design.
    this.mcpHandler = createMcpHandler(this.requestFactory({ trustActingUserEmail: Boolean(s2sSecret) }), {
      legacy: 'stateless',
      onerror: (error) => this.logger.error('MCP handler error:', error),
    });
    const nodeMcpHandler = toNodeHandler(this.mcpHandler, {
      onerror: (error) => this.logger.error('MCP node adapter error:', error),
    });

    this.httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      // CORS headers applied to every response so browser-based MCP clients
      // (e.g. claude.ai custom connectors) can reach the server. '*' is safe
      // because credentials are carried via request headers, not cookies.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Accept, Authorization, Mcp-Session-Id, X-API-Key, X-API-Secret, X-Integration-Code, X-Impersonation-Resource-Id'
      );
      res.setHeader('Access-Control-Max-Age', '86400');

      // CORS preflight — respond before routing so every path (including /mcp)
      // answers OPTIONS with 204 and the headers above.
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      // Raw target, not a parsed URL: the signed path is exactly what was sent.
      const rawTarget = req.url ?? '/';
      const queryAt = rawTarget.indexOf('?');
      const pathname = queryAt === -1 ? rawTarget : rawTarget.slice(0, queryAt);

      // Health endpoint - no auth required (the container probe path)
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // `mcpTransport` (not `transport`) to avoid confusion with the network
        // scheme: the value refers to the MCP transport type (stdio vs
        // Streamable HTTP), not whether the service is served over HTTP/HTTPS.
        // `version` is included so operators can curl-check which build is
        // running without going through the MCP handshake.
        res.end(JSON.stringify({
          status: 'ok',
          version: getServerVersion(this.envConfig?.server?.version),
          mcpTransport: 'http',
          authMode: isGatewayMode ? 'gateway' : 'env',
          timestamp: new Date().toISOString()
        }));
        return;
      }

      // 404 for everything except the MCP path, before any auth.
      if (pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found', endpoints: ['/mcp', '/health'] }));
        return;
      }

      // MCP endpoint. The shared wrapper runs the S2S check FIRST, reads the
      // body once, and never rejects: an aborted upload or a throwing handler
      // ends that request, not the process. startHttpTransport refused to boot
      // without a >= 32 char secret, so there is no unauthenticated path.
      void handleGatewayRequest(
        req,
        res,
        {
          secret: s2sSecret,
          aud: S2S_AUDIENCE,
          floor: S2S_FLOOR,
          minVersion,
          // Legacy v1 verifier, unchanged: returns its version on success.
          verifyLegacy: (headerValue) => (verifyS2sHeader(headerValue, s2sSecret) ? 1 : 0),
          nonceCache,
          reportLimiter: reportRateLimiter,
          failureLimiter,
          logger: this.logger,
          requireSignedHeaders: REQUIRE_SIGNED_HEADERS,
        },
        async ({ parsedBody }) => {
          // In gateway mode, require the injected credential headers up front.
          // Falling through to the env-configured handlers would serve the
          // server operator's tenant data to whoever sent the unauthenticated
          // request: a cross-tenant leak. Reject explicitly instead. The
          // factory re-reads the same headers from ctx.requestInfo to build the
          // per-request, tenant-isolated AutotaskService.
          if (isGatewayMode) {
            const credentials = parseCredentialsFromHeaders(req.headers as Record<string, string | string[] | undefined>);
            if (!credentials.username || !credentials.secret || !credentials.integrationCode) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                jsonrpc: '2.0',
                error: {
                  code: -32001,
                  message: 'Unauthorized: missing required gateway credentials (X-API-Key, X-API-Secret, X-Integration-Code)',
                },
                id: null,
              }));
              return;
            }
          }

          // Delegate to the dual-era handler. The wrapper already consumed the
          // body (it hashed those exact bytes), so the parsed value is handed
          // over. Legacy-era GET/DELETE answer 405 inside the handler, as before.
          // Cast: the adapter's duck-typed NodeIncomingMessageLike declares
          // `method?: string`, which node:http's IncomingMessage doesn't satisfy.
          await nodeMcpHandler(req as unknown as Parameters<typeof nodeMcpHandler>[0], res, parsedBody).catch((err) => {
            this.logger.error('MCP transport error:', err);
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal error' },
                id: null,
              }));
            }
          });
        },
      );
    });

    await new Promise<void>((resolve) => {
      this.httpServer!.listen(port, host, () => {
        const bound = this.httpServer!.address();
        const shown = bound && typeof bound !== 'string'
          ? `${bound.address}:${bound.port}`
          : `${host}:${port}`;
        this.logger.info(`Autotask MCP Server listening on http://${shown}/mcp`);
        this.logger.info(`Health check available at http://${shown}/health`);
        this.logger.info(`Authentication mode: ${isGatewayMode ? 'gateway (header-based)' : 'env (environment variables)'}`);
        resolve();
      });
    });
  }

  /**
   * Stop the server gracefully
   */
  async stop(): Promise<void> {
    this.logger.info('Stopping Autotask MCP Server...');
    if (this.httpServer) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer!.close((err) => err ? reject(err) : resolve());
      });
    }
    if (this.mcpHandler) {
      await this.mcpHandler.close();
      this.mcpHandler = undefined;
    }
    if (this.stdioHandle) {
      await this.stdioHandle.close();
      this.stdioHandle = undefined;
    }
    this.logger.info('Autotask MCP Server stopped');
  }

  /**
   * Get server instructions for clients
   */
  private getServerInstructions(): string {
    const metaToolCount = 4;
    const totalToolCount = TOOL_DEFINITIONS.length;
    const discoverableToolCount = totalToolCount - metaToolCount;
    const categoryBreakdown = Object.entries(TOOL_CATEGORIES)
      .map(([name, { description, tools }]) => `- **${name}** (${tools.length}): ${description}`)
      .join('\n');

    const availableToolsSection = this.lazyLoading
      ? `## Available Tools (${totalToolCount} total; this server has LAZY_LOADING=true):
Only the 4 meta-tools above are exposed directly. The other ${discoverableToolCount} tools are reachable through discovery: browse or keyword-search them with autotask_list_categories / autotask_list_category_tools, then invoke the one you need via autotask_execute_tool. The full catalogue, by category:

${categoryBreakdown}`
      : `## Available Tools (${totalToolCount} total; this server has LAZY_LOADING=false):
All tools below are exposed directly, by category:

${categoryBreakdown}`;

    return `
# Autotask MCP Server

This server provides access to Kaseya Autotask PSA data and operations through the Model Context Protocol.

## Available Resources:
- **autotask://companies/{id}** - Get company details by ID
- **autotask://companies** - List all companies
- **autotask://contacts/{id}** - Get contact details by ID
- **autotask://contacts** - List all contacts
- **autotask://tickets/{id}** - Get ticket details by ID
- **autotask://tickets** - List all tickets
- **autotask://time-entries** - List time entries

## Progressive Discovery (Lazy Loading):
When LAZY_LOADING=true, only 4 meta-tools are exposed initially:
- **autotask_list_categories** - List all available tool categories with descriptions and tool counts
- **autotask_list_category_tools** - Get full tool schemas for a category, and/or keyword-search tool names and descriptions across all categories (pass "query")
- **autotask_execute_tool** - Execute any tool by name with arguments (used in lazy loading mode)
- **autotask_router** - Suggest a tool from a natural-language description of the task

Recommended flow: call autotask_list_categories OR autotask_list_category_tools with a "query" to find the right tool by keyword, then call autotask_execute_tool with that tool's name and arguments.

${availableToolsSection}

## Picklist Discovery:
Use autotask_list_queues, autotask_list_ticket_statuses, or autotask_list_ticket_priorities to discover valid IDs before filtering. Use autotask_get_field_info for any entity's field definitions and picklist values.

## ID-to-Name Mapping:
All search and detail tools automatically include human-readable names for company and resource IDs in an _enhanced field on each result.

## Authentication:
This server requires valid Autotask API credentials. Ensure you have:
- AUTOTASK_USERNAME (API user email)
- AUTOTASK_SECRET (API secret key)
- AUTOTASK_INTEGRATION_CODE (integration code)

For more information, visit: https://github.com/WYRE-AI/autotask-mcp
`.trim();
  }
}