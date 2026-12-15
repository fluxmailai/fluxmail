import { z } from '@hono/zod-openapi';

export const id = z.string().trim().min(1);
export const accountId = id.openapi({ example: 'acct_123' });
export const accountParams = z.object({ accountId }).strict();
