import { test as nodeTest } from 'node:test';

// Real pagination and write timeouts intentionally exceed Bun's five-second default.
export const test = (name, run) => nodeTest(name, { timeout: 90_000 }, run);
