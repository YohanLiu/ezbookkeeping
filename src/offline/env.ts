// tsconfig `include: ["src/**/*"]` skips a `.d.ts` file when a same-name `.ts` sibling exists,
// so reference `env.d.ts` explicitly to include its global `__EBK_OFFLINE__` declaration.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- intentional local path reference
/// <reference path="./env.d.ts" />

export function isOfflineMode(): boolean { return typeof __EBK_OFFLINE__ !== 'undefined' && __EBK_OFFLINE__; }
