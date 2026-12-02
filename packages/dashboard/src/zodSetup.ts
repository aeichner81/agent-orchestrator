// Must be imported before anything that creates a schema: zod reads this setting then. The page's
// content security policy forbids eval, which zod would otherwise try.
import { z } from 'zod';

z.config({ jitless: true });
