// Entry for `exs hook`: loads only the guard, so the PreToolUse check stays fast.
import { runHook } from './guard.ts';
await runHook();
