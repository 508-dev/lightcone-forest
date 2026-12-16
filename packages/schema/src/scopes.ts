import { z } from 'zod';

export const TOKEN_SCOPES = ['ingest', 'read', 'admin', 'feed'] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const tokenScopeSchema = z.enum(TOKEN_SCOPES);
export const tokenScopesSchema = z.array(tokenScopeSchema).min(1);
