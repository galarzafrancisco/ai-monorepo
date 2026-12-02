import { ActorType } from 'src/identity-provider/enums';

/**
 * Shape of the JWT payload we issue for access tokens.
 * Service layer consumes this pure type instead of HTTP DTO classes (see docs/reviews/dto-service-layer-types.md).
 */
export interface AccessTokenClaims {
  /**
   * Issuer - authorization server identifier (URL)
   */
  iss: string;

  /**
   * Subject - represents the resource owner or actor on whose behalf the client is operating
   */
  sub: string;

  email?: string;
  displayName?: string;

  /**
   * Actor slug - human-friendly identifier for the actor
   */
  actor_slug: string;

  /**
   * Actor type - 'user' or 'agent'
   */
  actor_type: ActorType;

  /**
   * Actor ID - UUID of the actor entity
   */
  actor_id: string;

  /**
   * Workspace the actor is working in. Every request made with this token is
   * scoped to it. Absent on tokens minted before workspaces existed.
   * See docs/architecture/workspaces.md.
   */
  workspace_id?: string;

  /**
   * Audience - the resource server(s) that should accept this token
   */
  aud: string | string[];

  /**
   * Expiration time (seconds since Unix epoch)
   */
  exp: number;

  /**
   * Issued-at time (seconds since Unix epoch)
   */
  iat: number;

  /**
   * Unique identifier for the token to support replay protection
   */
  jti: string;

  /**
   * Client identifier that was issued during registration
   */
  client_id: string;

  /**
   * Scopes granted to the client, stored as individual scope strings
   */
  scope: string[];

  /**
   * MCP server identifier (providedId) that the token is scoped to
   */
  mcp_server_identifier?: string;

  /**
   * Resource URL associated with the authorization request
   */
  resource: string;

  /**
   * Version of the MCP server contract that this token was minted for
   */
  version: string;

  /**
   * Actor ID of who issued this token (for manually issued tokens).
   * Used for audit trail when a human issues a token for an agent.
   */
  issued_by?: string;

  /**
   * Token kind discriminator. Omitted for legacy/non tool-specific access tokens.
   */
  token_kind?: 'tool';

  /**
   * MCP server providedId this token is constrained to when token_kind is `tool`.
   */
  tool_id?: string;

  /**
   * Tool-local scopes authorized for this token when token_kind is `tool`.
   */
  tool_scopes?: string[];
}
