import { z } from 'zod';

const MAX_ID_CHARS = 512;
export const idParam = z.string().min(1).max(MAX_ID_CHARS);
export const accountIdParam = idParam
  .optional()
  .describe('Account to operate on. Optional when exactly one account is connected.');
