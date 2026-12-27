/**
 * Isolated Worker thread running QuickJS-WASM for Code Mode scripts.
 * Never exposes Node.js I/O, fetch, process, require, timers, or WebAssembly to script code.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { parentPort, workerData } from 'node:worker_threads';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import type {
  CodemodeErrorCode,
  CodemodeExecutionError,
  CodemodeImageItem,
  CodemodeParentMessage,
  CodemodeStoreWrites,
  CodemodeWorkerData,
  CodemodeWorkerMessage,
} from './types.js';

const FORBIDDEN_STORE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_STORE_KEY_LENGTH = 256;
const DATA_IMAGE_URL_PATTERN = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const BOOTSTRAP_FACTORY = `(function(bridge) {
  'use strict';
  const toolNames = bridge.getToolNames();
  const rawTools = Object.create(null);
  for (let i = 0; i < toolNames.length; i += 1) {
    const toolName = toolNames[i];
    rawTools[toolName] = function(args) {
      let argsJson;
      try {
        argsJson = JSON.stringify(args === undefined ? {} : args);
      } catch (err) {
        return Promise.reject(new TypeError('Tool arguments must be JSON-serializable: ' + String(err)));
      }
      if (argsJson === undefined) {
        return Promise.reject(new TypeError('Tool arguments must be JSON-serializable'));
      }
      return bridge.callTool(toolName, argsJson).then(function(resultJson) {
        return resultJson === undefined ? undefined : JSON.parse(resultJson);
      });
    };
  }
  const toolsProxy = new Proxy(rawTools, {
    get: function(target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(target, prop)) {
        return target[prop];
      }
      if (typeof prop === 'string') {
        return function() {
          return Promise.reject(new Error('Unknown tool: ' + prop));
        };
      }
      return undefined;
    },
    set: function() { return false; },
    deleteProperty: function() { return false; },
    defineProperty: function() { return false; },
  });

  function formatArg(value) {
    if (typeof value === 'string') return value;
    try {
      const json = JSON.stringify(value);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  }

  function makeLogger() {
    return function() {
      const parts = [];
      for (let i = 0; i < arguments.length; i += 1) {
        parts.push(formatArg(arguments[i]));
      }
      bridge.appendText(parts.join(' '), true);
    };
  }

  const allToolsRaw = JSON.parse(bridge.getAllToolsJson());
  for (let i = 0; i < allToolsRaw.length; i += 1) {
    Object.freeze(allToolsRaw[i]);
  }
  const allToolsFrozen = Object.freeze(allToolsRaw);

  const consoleObj = Object.freeze({
    log: makeLogger(),
    info: makeLogger(),
    warn: makeLogger(),
    error: makeLogger(),
    debug: makeLogger(),
  });

  globalThis.tools = toolsProxy;
  globalThis.ALL_TOOLS = allToolsFrozen;
  globalThis.text = function(value) {
    bridge.appendText(formatArg(value), false);
  };
  globalThis.console = consoleObj;
  globalThis.image = function(item) {
    let itemJson;
    try {
      itemJson = JSON.stringify(item);
    } catch (err) {
      throw new TypeError('image() argument must be JSON-serializable: ' + String(err));
    }
    if (itemJson === undefined) {
      throw new TypeError('image() argument must be JSON-serializable');
    }
    bridge.addImage(itemJson);
  };
  globalThis.store = function(key, value) {
    if (value === undefined) {
      bridge.storeSet(key, undefined);
      return;
    }
    let valueJson;
    try {
      valueJson = JSON.stringify(value);
    } catch (err) {
      throw new TypeError('store() value must be JSON-serializable: ' + String(err));
    }
    if (valueJson === undefined) {
      throw new TypeError('store() value must be JSON-serializable');
    }
    bridge.storeSet(key, valueJson);
  };
  globalThis.load = function(key) {
    const raw = bridge.storeGet(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  };
  globalThis.exit = function() {
    bridge.exit();
  };

  Object.defineProperty(globalThis, 'tools', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'ALL_TOOLS', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'text', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'console', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'image', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'store', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'load', { writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, 'exit', { writable: false, configurable: false, enumerable: true });
})`;

function validateStoreKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_STORE_KEY_LENGTH) {
    throw new TypeError(`store key must be a non-empty string up to ${MAX_STORE_KEY_LENGTH} characters`);
  }
  if (FORBIDDEN_STORE_KEYS.has(key)) {
    throw new TypeError(`forbidden store key: ${key}`);
  }
  return key;
}

function normalizeImageMime(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower === 'image/jpg' ? 'image/jpeg' : lower;
}

function validateImagePayload(item: unknown): CodemodeImageItem {
  let mediaType = '';
  let data = '';

  if (typeof item === 'string') {
    const match = DATA_IMAGE_URL_PATTERN.exec(item.trim());
    if (match === null) {
      throw new TypeError('image() only accepts data:image/*;base64,... URLs or standard image blocks; remote URLs are rejected');
    }
    mediaType = normalizeImageMime(match[1] ?? '');
    data = match[2] ?? '';
  } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    if (record.type === 'image' && record.source !== null && typeof record.source === 'object' && !Array.isArray(record.source)) {
      const source = record.source as Record<string, unknown>;
      if (source.type !== 'base64' || typeof source.media_type !== 'string' || typeof source.data !== 'string') {
        throw new TypeError('image() block source must be { type: "base64", media_type, data }');
      }
      mediaType = normalizeImageMime(source.media_type);
      data = source.data.trim();
    } else if (record.type === 'image' && typeof record.data === 'string' && typeof record.mimeType === 'string') {
      mediaType = normalizeImageMime(record.mimeType);
      data = record.data.trim();
    } else if (record.type === 'image_url' && record.image_url !== null && typeof record.image_url === 'object' && !Array.isArray(record.image_url)) {
      const urlObj = record.image_url as Record<string, unknown>;
      if (typeof urlObj.url !== 'string') {
        throw new TypeError('image_url block requires a string data URL');
      }
      const match = DATA_IMAGE_URL_PATTERN.exec(urlObj.url.trim());
      if (match === null) {
        throw new TypeError('image_url block only accepts data:image/*;base64,... URLs; remote URLs are rejected');
      }
      mediaType = normalizeImageMime(match[1] ?? '');
      data = match[2] ?? '';
    } else {
      throw new TypeError('image() received an unsupported image block shape');
    }
  } else {
    throw new TypeError('image() expects a data URL string or standard image block object');
  }

  if (!ALLOWED_IMAGE_MIME_TYPES.has(mediaType)) {
    throw new TypeError(`unsupported image media type: ${mediaType}`);
  }
  if (data.length === 0 || !BASE64_PATTERN.test(data)) {
    throw new TypeError('image() payload must contain valid non-empty base64 data');
  }
  return { mediaType, data };
}

function classifyError(error: unknown, fallbackCode: CodemodeErrorCode = 'codemode_runtime_error'): CodemodeExecutionError {
  if (error !== null && typeof error === 'object') {
    const rec = error as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof rec.name === 'string' ? rec.name : '';
    const message = typeof rec.message === 'string' ? rec.message : String(error);
    const stack = typeof rec.stack === 'string' ? rec.stack : undefined;
    const lower = message.toLowerCase();
    let code: CodemodeErrorCode = fallbackCode;
    if (lower.includes('out of memory')) {
      code = 'codemode_oom';
    } else if (name === 'SyntaxError') {
      code = 'codemode_syntax_error';
    } else if (lower.includes('output limit exceeded')) {
      code = 'codemode_output_limit';
    } else if (lower.includes('store ') && lower.includes('limit exceeded')) {
      code = 'codemode_store_limit';
    } else if (lower.includes('interrupted')) {
      code = 'codemode_timeout';
    }
    return { code, message, ...(stack === undefined ? {} : { stack }) };
  }
  const message = String(error);
  const lower = message.toLowerCase();
  const code: CodemodeErrorCode = lower.includes('out of memory')
    ? 'codemode_oom'
    : lower.includes('interrupted')
      ? 'codemode_timeout'
      : fallbackCode;
  return { code, message };
}

function post(message: CodemodeWorkerMessage): void {
  if (parentPort === null) {
    throw new Error('codemode worker requires a parentPort');
  }
  parentPort.postMessage(message);
}

function buildStoreWrites(
  writtenValues: ReadonlyMap<string, string>,
  deletedKeys: ReadonlySet<string>,
): CodemodeStoreWrites {
  const set: Record<string, unknown> = Object.create(null);
  for (const [key, json] of writtenValues.entries()) {
    set[key] = JSON.parse(json) as unknown;
  }
  return {
    set,
    delete: [...deletedKeys],
  };
}

function entryByteSize(key: string, json: string): number {
  return Buffer.byteLength(key, 'utf8') + Buffer.byteLength(json, 'utf8');
}

function dumpErrorFromHandle(vm: QuickJSContext, handle: QuickJSHandle): CodemodeExecutionError {
  const dumped = vm.dump(handle) as unknown;
  return classifyError(dumped);
}

async function run(): Promise<void> {
  if (parentPort === null) {
    throw new Error('codemode worker must run inside worker_threads');
  }
  const data = workerData as CodemodeWorkerData;
  const interruptView = new Int32Array(data.interruptBuffer);
  const deadline = Date.now() + data.limits.timeoutMs;

  const quickjs = await newQuickJSWASMModuleFromVariant(
    import('@jitl/quickjs-wasmfile-release-sync'),
  );
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(data.limits.memoryLimitBytes);
  runtime.setMaxStackSize(data.limits.maxStackSizeBytes);

  let exited = false;
  let outputText = '';
  let outputBytes = 0;
  let toolCallCount = 0;
  let nextToolCallId = 1;
  let totalImageBytes = 0;
  const images: CodemodeImageItem[] = [];
  const pendingCalls = new Map<number, QuickJSDeferredPromise>();

  const storeMap = new Map<string, string>();
  const writtenValues = new Map<string, string>();
  const deletedKeys = new Set<string>();
  let storeTotalBytes = 0;

  for (const [key, value] of Object.entries(data.storeSnapshot)) {
    if (FORBIDDEN_STORE_KEYS.has(key)) continue;
    const json = JSON.stringify(value);
    if (json === undefined) continue;
    storeMap.set(key, json);
    storeTotalBytes += entryByteSize(key, json);
  }

  let finished = false;
  const finish = (message: CodemodeWorkerMessage): void => {
    if (finished) return;
    finished = true;
    for (const deferred of pendingCalls.values()) {
      deferred.dispose();
    }
    pendingCalls.clear();
    try {
      vm.dispose();
    } catch {
      // Context may already be unwinding after interrupt/OOM.
    }
    try {
      runtime.dispose();
    } catch {
      // Runtime may already be unwinding after interrupt/OOM.
    }
    post(message);
    parentPort?.close();
  };

  const interruptReason = (): 'exit' | 'cancel' | 'timeout' | null => {
    if (exited) return 'exit';
    const flag = Atomics.load(interruptView, 0);
    if (flag === 1) return 'cancel';
    if (flag === 2) return 'timeout';
    if (Date.now() >= deadline) return 'timeout';
    return null;
  };

  runtime.setInterruptHandler(() => interruptReason() !== null);

  const vm = runtime.newContext();

  const appendOutput = (chunk: string, addNewline: boolean): void => {
    const piece = addNewline ? `${outputText.length > 0 && !outputText.endsWith('\n') ? '\n' : ''}${chunk}\n` : chunk;
    const bytes = Buffer.byteLength(piece, 'utf8');
    if (outputBytes + bytes > data.limits.maxOutputBytes) {
      throw new Error(`output limit exceeded (${data.limits.maxOutputBytes} bytes)`);
    }
    outputText += piece;
    outputBytes += bytes;
  };

  const bridgeHandle = vm.newObject();
  const ownedBridgeHandles: QuickJSHandle[] = [];
  const attachFn = (name: string, fn: Parameters<QuickJSContext['newFunction']>[1]): void => {
    const handle = vm.newFunction(name, fn);
    ownedBridgeHandles.push(handle);
    vm.setProp(bridgeHandle, name, handle);
  };

  attachFn('getToolNames', () => {
    const arr = vm.newArray();
    for (let i = 0; i < data.allTools.length; i += 1) {
      const s = vm.newString(data.allTools[i]!.name);
      vm.setProp(arr, i, s);
      s.dispose();
    }
    return arr;
  });

  attachFn('getAllToolsJson', () => vm.newString(JSON.stringify(data.allTools)));

  attachFn('appendText', (textHandle, addNewlineHandle) => {
    const text = vm.getString(textHandle);
    const addNewline = addNewlineHandle !== undefined && vm.dump(addNewlineHandle) === true;
    appendOutput(text, addNewline);
  });

  attachFn('addImage', (itemJsonHandle) => {
    const itemJson = vm.getString(itemJsonHandle);
    let parsed: unknown;
    try {
      parsed = JSON.parse(itemJson);
    } catch {
      throw new TypeError('image() payload must be valid JSON');
    }
    if (images.length >= data.limits.maxImageCount) {
      throw new Error(`image limit exceeded (max ${data.limits.maxImageCount} images)`);
    }
    const validated = validateImagePayload(parsed);
    const imageBytes = Buffer.byteLength(validated.data, 'utf8');
    if (totalImageBytes + imageBytes > data.limits.maxImageBytes) {
      throw new Error(`image output limit exceeded (${data.limits.maxImageBytes} bytes)`);
    }
    totalImageBytes += imageBytes;
    images.push(validated);
  });

  attachFn('storeSet', (keyHandle, valueJsonHandle) => {
    const rawKey = vm.dump(keyHandle) as unknown;
    const key = validateStoreKey(rawKey);
    const prevJson = storeMap.get(key);
    const prevBytes = prevJson === undefined ? 0 : entryByteSize(key, prevJson);

    if (valueJsonHandle === undefined || vm.typeof(valueJsonHandle) === 'undefined') {
      if (prevJson !== undefined) {
        storeMap.delete(key);
        storeTotalBytes -= prevBytes;
      }
      writtenValues.delete(key);
      deletedKeys.add(key);
      return;
    }

    const valueJson = vm.getString(valueJsonHandle);
    const valueBytes = Buffer.byteLength(valueJson, 'utf8');
    if (valueBytes > data.limits.maxStoreValueBytes) {
      throw new Error(`store value limit exceeded (${data.limits.maxStoreValueBytes} bytes)`);
    }
    const nextBytes = entryByteSize(key, valueJson);
    const projectedTotal = storeTotalBytes - prevBytes + nextBytes;
    if (projectedTotal > data.limits.maxStoreTotalBytes) {
      throw new Error(`store total limit exceeded (${data.limits.maxStoreTotalBytes} bytes)`);
    }
    storeMap.set(key, valueJson);
    storeTotalBytes = projectedTotal;
    writtenValues.set(key, valueJson);
    deletedKeys.delete(key);
  });

  attachFn('storeGet', (keyHandle) => {
    const rawKey = vm.dump(keyHandle) as unknown;
    const key = validateStoreKey(rawKey);
    const json = storeMap.get(key);
    return json === undefined ? vm.undefined : vm.newString(json);
  });

  attachFn('exit', () => {
    exited = true;
    throw new Error('__LIGULE_CODEMODE_EXIT__');
  });

  attachFn('callTool', (nameHandle, argsJsonHandle) => {
    const name = vm.getString(nameHandle);
    const argsJson = vm.getString(argsJsonHandle);
    const id = nextToolCallId;
    nextToolCallId += 1;
    toolCallCount += 1;
    const deferred = vm.newPromise();
    pendingCalls.set(id, deferred);
    post({ type: 'tool_call', id, name, argsJson });
    return deferred.handle;
  });

  const bootstrapResult = vm.evalCode(BOOTSTRAP_FACTORY, '<codemode-bootstrap>');
  if (bootstrapResult.error !== undefined) {
    const err = dumpErrorFromHandle(vm, bootstrapResult.error);
    bootstrapResult.error.dispose();
    finish({
      type: 'done',
      ok: false,
      exited: false,
      output: outputText,
      hasReturnValue: false,
      images,
      toolCallCount,
      error: err,
    });
    return;
  }
  const factoryHandle = bootstrapResult.value;
  const initResult = vm.callFunction(factoryHandle, vm.undefined, bridgeHandle);
  factoryHandle.dispose();
  for (const h of ownedBridgeHandles) h.dispose();
  bridgeHandle.dispose();
  if (initResult.error !== undefined) {
    const err = dumpErrorFromHandle(vm, initResult.error);
    initResult.error.dispose();
    finish({
      type: 'done',
      ok: false,
      exited: false,
      output: outputText,
      hasReturnValue: false,
      images,
      toolCallCount,
      error: err,
    });
    return;
  }
  initResult.value.dispose();

  // Keep line numbers identical to `data.code` by opening the wrapper on line 1.
  const wrappedCode = `(async () => {${data.code}\n})()`;
  const evalResult = vm.evalCode(wrappedCode, data.filename, { type: 'global' });

  let mainPromiseHandle: QuickJSHandle | null = null;
  let mainState: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  let mainValueJson: string | undefined;
  let mainHasValue = false;
  let mainError: CodemodeExecutionError | undefined;

  const inspectMainPromise = (): void => {
    if (mainPromiseHandle === null || mainState !== 'pending') return;
    const state = vm.getPromiseState(mainPromiseHandle);
    if (state.type === 'fulfilled') {
      mainState = 'fulfilled';
      const val = state.value;
      if (vm.typeof(val) !== 'undefined') {
        const jsonFn = vm.evalCode('JSON.stringify', '<codemode-serialize>');
        if (jsonFn.error !== undefined) {
          mainState = 'rejected';
          mainError = dumpErrorFromHandle(vm, jsonFn.error);
          jsonFn.error.dispose();
        } else {
          const serialized = vm.callFunction(jsonFn.value, vm.undefined, val);
          jsonFn.value.dispose();
          if (serialized.error !== undefined) {
            mainState = 'rejected';
            mainError = dumpErrorFromHandle(vm, serialized.error);
            serialized.error.dispose();
          } else if (vm.typeof(serialized.value) !== 'undefined') {
            const rawJson = vm.getString(serialized.value);
            serialized.value.dispose();
            const retBytes = Buffer.byteLength(rawJson, 'utf8');
            if (retBytes > data.limits.maxOutputBytes) {
              mainState = 'rejected';
              mainError = {
                code: 'codemode_output_limit',
                message: `return value limit exceeded (${data.limits.maxOutputBytes} bytes)`,
              };
            } else {
              mainHasValue = true;
              mainValueJson = rawJson;
            }
          } else {
            serialized.value.dispose();
          }
        }
      }
      val.dispose();
    } else if (state.type === 'rejected') {
      mainState = 'rejected';
      mainError = dumpErrorFromHandle(vm, state.error);
      state.error.dispose();
    }
  };

  const pumpJobsAndCheck = (): void => {
    if (finished) return;
    while (!finished) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error !== undefined) {
        const err = dumpErrorFromHandle(vm, jobs.error);
        jobs.error.dispose();
        const reason = interruptReason();
        if (exited) {
          mainPromiseHandle?.dispose();
          mainPromiseHandle = null;
          finish({
            type: 'done',
            ok: true,
            exited: true,
            output: outputText,
            hasReturnValue: false,
            images,
            toolCallCount,
            storeWrites: buildStoreWrites(writtenValues, deletedKeys),
          });
          return;
        }
        mainPromiseHandle?.dispose();
        mainPromiseHandle = null;
        finish({
          type: 'done',
          ok: false,
          exited: false,
          output: outputText,
          hasReturnValue: false,
          images,
          toolCallCount,
          error: reason === 'cancel'
            ? { code: 'codemode_cancelled', message: 'Script execution cancelled' }
            : reason === 'timeout'
              ? { code: 'codemode_timeout', message: `Script exceeded timeout of ${data.limits.timeoutMs} ms` }
              : err,
        });
        return;
      }
      if (jobs.value === 0) break;
    }

    if (exited) {
      mainPromiseHandle?.dispose();
      mainPromiseHandle = null;
      finish({
        type: 'done',
        ok: true,
        exited: true,
        output: outputText,
        hasReturnValue: false,
        images,
        toolCallCount,
        storeWrites: buildStoreWrites(writtenValues, deletedKeys),
      });
      return;
    }

    const reason = interruptReason();
    if (reason === 'cancel' || reason === 'timeout') {
      mainPromiseHandle?.dispose();
      mainPromiseHandle = null;
      finish({
        type: 'done',
        ok: false,
        exited: false,
        output: outputText,
        hasReturnValue: false,
        images,
        toolCallCount,
        error: reason === 'cancel'
          ? { code: 'codemode_cancelled', message: 'Script execution cancelled' }
          : { code: 'codemode_timeout', message: `Script exceeded timeout of ${data.limits.timeoutMs} ms` },
      });
      return;
    }

    inspectMainPromise();

    if (mainState === 'fulfilled') {
      mainPromiseHandle?.dispose();
      mainPromiseHandle = null;
      finish({
        type: 'done',
        ok: true,
        exited: false,
        output: outputText,
        hasReturnValue: mainHasValue,
        ...(mainHasValue && mainValueJson !== undefined ? { returnValueJson: mainValueJson } : {}),
        images,
        toolCallCount,
        storeWrites: buildStoreWrites(writtenValues, deletedKeys),
      });
      return;
    }

    if (mainState === 'rejected') {
      mainPromiseHandle?.dispose();
      mainPromiseHandle = null;
      finish({
        type: 'done',
        ok: false,
        exited: false,
        output: outputText,
        hasReturnValue: false,
        images,
        toolCallCount,
        error: mainError ?? { code: 'codemode_runtime_error', message: 'Script rejected without an error value' },
      });
      return;
    }

    // Deadlock check: no active tool calls and no pending microtasks, yet main promise is still pending.
    if (pendingCalls.size === 0) {
      mainPromiseHandle?.dispose();
      mainPromiseHandle = null;
      finish({
        type: 'done',
        ok: false,
        exited: false,
        output: outputText,
        hasReturnValue: false,
        images,
        toolCallCount,
        error: {
          code: 'codemode_deadlock',
          message: 'Script promise remained pending with no active tool calls or pending microtasks',
        },
      });
    }
  };

  if (evalResult.error !== undefined) {
    const err = dumpErrorFromHandle(vm, evalResult.error);
    evalResult.error.dispose();
    const reason = interruptReason();
    if (exited) {
      finish({
        type: 'done',
        ok: true,
        exited: true,
        output: outputText,
        hasReturnValue: false,
        images,
        toolCallCount,
        storeWrites: buildStoreWrites(writtenValues, deletedKeys),
      });
      return;
    }
    finish({
      type: 'done',
      ok: false,
      exited: false,
      output: outputText,
      hasReturnValue: false,
      images,
      toolCallCount,
      error: reason === 'cancel'
        ? { code: 'codemode_cancelled', message: 'Script execution cancelled' }
        : reason === 'timeout'
          ? { code: 'codemode_timeout', message: `Script exceeded timeout of ${data.limits.timeoutMs} ms` }
          : err,
    });
    return;
  }

  mainPromiseHandle = evalResult.value;

  parentPort.on('message', (msg: CodemodeParentMessage) => {
    if (finished || msg.type !== 'tool_result') return;
    const deferred = pendingCalls.get(msg.id);
    if (deferred === undefined) return;
    pendingCalls.delete(msg.id);

    if (msg.ok) {
      const valueHandle = msg.valueJson === undefined ? vm.undefined : vm.newString(msg.valueJson);
      deferred.resolve(valueHandle);
      if (valueHandle !== vm.undefined) valueHandle.dispose();
    } else {
      const errHandle = vm.newError(msg.errorMessage ?? 'Tool call failed');
      deferred.reject(errHandle);
      errHandle.dispose();
    }
    deferred.dispose();
    pumpJobsAndCheck();
  });

  pumpJobsAndCheck();
}

run().catch((error: unknown) => {
  const err = classifyError(error, 'codemode_worker_error');
  try {
    post({
      type: 'done',
      ok: false,
      exited: false,
      output: '',
      hasReturnValue: false,
      images: [],
      toolCallCount: 0,
      error: err,
    });
  } catch {
    process.stderr.write(`codemode worker fatal error: ${err.message}\n`);
    process.exitCode = 1;
  }
});
