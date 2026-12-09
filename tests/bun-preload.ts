// Bun preload shim: maps `orca/testing` to Node's built-in assert/test APIs for single-process `bun run test:fast`.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { mock } from 'bun:test'

mock.module('orca/testing', () => ({ assert, describe, test, beforeEach, afterEach }))
