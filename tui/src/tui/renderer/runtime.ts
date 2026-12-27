/**
 * Lightweight zero-dependency component/hook runtime driving `createTerminalRenderer`.
 * Replaces React and Ink in `@ligule/tui` with per-instance hook isolation,
 * stable `useState` setters, real unmount cleanups, inline Text styling, and scrollback-safe rendering.
 */
import { StringDecoder } from 'node:string_decoder';
import { createInputParser } from './input.js';
import { createTerminalRenderer, CURSOR_HIDE, CURSOR_SHOW, truncateAnsiLine, truncateAnsiMiddle, wrapAnsiText } from './screen.js';

export interface Key {
  readonly upArrow: boolean;
  readonly downArrow: boolean;
  readonly leftArrow: boolean;
  readonly rightArrow: boolean;
  readonly pageDown: boolean;
  readonly pageUp: boolean;
  readonly home: boolean;
  readonly end: boolean;
  readonly return: boolean;
  readonly escape: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly tab: boolean;
  readonly backspace: boolean;
  readonly delete: boolean;
  readonly meta: boolean;
}

export type InputHandler = (input: string, key: Key) => void;
export type PasteHandler = (text: string) => void;

export type NodeChild = VNode | string | number | boolean | null | undefined | readonly NodeChild[];
export type ReactNode = NodeChild;
export type SetStateAction<T> = T | ((prev: T) => T);
export type Dispatch<A> = (action: A) => void;

export interface VNode {
  readonly type: string | symbol | ((props: never) => NodeChild);
  readonly props: Record<string, unknown>;
}

export type ReactElement = VNode;
export interface MutableRefObject<T> {
  current: T;
}
export interface RefObject<T> {
  readonly current: T;
}
export type DependencyList = readonly unknown[];

export const Fragment: symbol = Symbol('ligule.tui.Fragment');
export const Box: symbol = Symbol('ligule.tui.Box');
export const Text: symbol = Symbol('ligule.tui.Text');

export interface StaticProps<T = unknown> {
  readonly items: readonly T[];
  readonly children: (item: T, index: number) => NodeChild;
  readonly style?: Record<string, unknown>;
}

export function Static<T>(_props: StaticProps<T>): NodeChild {
  return null;
}

export function createElement<P extends object>(
  type: (props: P) => NodeChild,
  props?: (P & { key?: string | number | null }) | null,
  ...children: NodeChild[]
): VNode;
export function createElement(
  type: string | symbol,
  props?: Record<string, unknown> | null,
  ...children: NodeChild[]
): VNode;
export function createElement(
  type: VNode['type'],
  props?: Record<string, unknown> | null,
  ...children: NodeChild[]
): VNode {
  const nextProps: Record<string, unknown> = { ...(props ?? {}) };
  if (children.length === 1) nextProps.children = children[0];
  else if (children.length > 1) nextProps.children = children;
  return { type, props: nextProps };
}

interface HookState {
  value: unknown;
  deps?: DependencyList;
  cleanup?: () => void;
  setter?: Dispatch<unknown>;
}

interface ComponentInstance {
  readonly hooks: HookState[];
  cursor: number;
  readonly staticKeys: Set<string>;
}

interface FiberRuntime {
  readonly instances: Map<string, ComponentInstance>;
  visited: Set<string>;
  currentInstance: ComponentInstance | null;
  pendingEffects: Array<() => void>;
  scheduleRender: () => void;
  exit: (error?: unknown) => void;
  suspendTerminal: <T>(fn: () => T) => T;
  staticLines: string[];
  inputHandlers: Set<InputHandler>;
  pasteHandlers: Set<PasteHandler>;
}

let activeRuntime: FiberRuntime | null = null;

function requireInstance(name: string): { rt: FiberRuntime; inst: ComponentInstance } {
  if (activeRuntime === null || activeRuntime.currentInstance === null) {
    throw new Error(`${name} must be called during a TUI component render`);
  }
  return { rt: activeRuntime, inst: activeRuntime.currentInstance };
}

function getInstance(rt: FiberRuntime, path: string): ComponentInstance {
  let inst = rt.instances.get(path);
  if (inst === undefined) {
    inst = { hooks: [], cursor: 0, staticKeys: new Set<string>() };
    rt.instances.set(path, inst);
  }
  rt.visited.add(path);
  return inst;
}

function depsEqual(a: DependencyList | undefined, b: DependencyList | undefined): boolean {
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export function useState<T>(initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>];
export function useState<T = undefined>(): [T | undefined, Dispatch<SetStateAction<T | undefined>>];
export function useState<T>(initial?: T | (() => T)): [T | undefined, Dispatch<SetStateAction<T | undefined>>] {
  const { rt, inst } = requireInstance('useState');
  const idx = inst.cursor++;
  if (idx >= inst.hooks.length) {
    const slot: HookState = {
      value: typeof initial === 'function' ? (initial as () => T)() : initial,
    };
    // Stable setter identity across renders prevents effect dependency loops.
    slot.setter = (next: unknown) => {
      const prev = slot.value as T | undefined;
      const resolved = typeof next === 'function'
        ? (next as (p: T | undefined) => T | undefined)(prev)
        : (next as T | undefined);
      if (!Object.is(prev, resolved)) {
        slot.value = resolved;
        rt.scheduleRender();
      }
    };
    inst.hooks.push(slot);
  }
  const slot = inst.hooks[idx]!;
  return [slot.value as T | undefined, slot.setter as Dispatch<SetStateAction<T | undefined>>];
}

export function useRef<T>(initial: T): MutableRefObject<T> {
  const { inst } = requireInstance('useRef');
  const idx = inst.cursor++;
  if (idx >= inst.hooks.length) {
    inst.hooks.push({ value: { current: initial } });
  }
  return inst.hooks[idx]!.value as MutableRefObject<T>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: DependencyList): T {
  const { inst } = requireInstance('useCallback');
  const idx = inst.cursor++;
  if (idx >= inst.hooks.length || !depsEqual(inst.hooks[idx]!.deps, deps)) {
    inst.hooks[idx] = { value: fn, deps };
  }
  return inst.hooks[idx]!.value as T;
}

export function useMemo<T>(factory: () => T, deps: DependencyList): T {
  const { inst } = requireInstance('useMemo');
  const idx = inst.cursor++;
  if (idx >= inst.hooks.length || !depsEqual(inst.hooks[idx]!.deps, deps)) {
    inst.hooks[idx] = { value: factory(), deps };
  }
  return inst.hooks[idx]!.value as T;
}

export function useEffect(effect: () => void | (() => void), deps?: DependencyList): void {
  const { rt, inst } = requireInstance('useEffect');
  const idx = inst.cursor++;
  const prev = inst.hooks[idx];
  const shouldRun = prev === undefined || deps === undefined || !depsEqual(prev.deps, deps);
  if (shouldRun) {
    const slot: HookState = { value: null, deps, cleanup: prev?.cleanup };
    inst.hooks[idx] = slot;
    rt.pendingEffects.push(() => {
      slot.cleanup?.();
      const cleanup = effect();
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    });
  }
}

export function useLayoutEffect(effect: () => void | (() => void), deps?: DependencyList): void {
  useEffect(effect, deps);
}

export function useApp(): {
  exit: (error?: unknown) => void;
  suspendTerminal: <T>(fn: () => T) => T;
} {
  const { rt } = requireInstance('useApp');
  return {
    exit: rt.exit,
    suspendTerminal: rt.suspendTerminal,
  };
}

export function useInput(handler: InputHandler, options?: { readonly isActive?: boolean }): void {
  const { rt } = requireInstance('useInput');
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const active = options?.isActive ?? true;
  useEffect(() => {
    if (!active) return;
    const listener: InputHandler = (input, key) => handlerRef.current(input, key);
    rt.inputHandlers.add(listener);
    return () => { rt.inputHandlers.delete(listener); };
  }, [active]);
}

export function usePaste(handler: PasteHandler, options?: { readonly isActive?: boolean }): void {
  const { rt } = requireInstance('usePaste');
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const active = options?.isActive ?? true;
  useEffect(() => {
    if (!active) return;
    const listener: PasteHandler = (text) => handlerRef.current(text);
    rt.pasteHandlers.add(listener);
    return () => { rt.pasteHandlers.delete(listener); };
  }, [active]);
}

const COLOR_CODES: Readonly<Record<string, number>> = Object.freeze({
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  gray: 90,
  grey: 90,
  blackBright: 90,
  redBright: 91,
  greenBright: 92,
  yellowBright: 93,
  blueBright: 94,
  magentaBright: 95,
  cyanBright: 96,
  whiteBright: 97,
});

function isNoColor(): boolean {
  return typeof process.env.NO_COLOR === 'string' && process.env.NO_COLOR !== '';
}

function styleWrappers(props: Record<string, unknown>): { open: string; close: string } {
  if (isNoColor()) return { open: '', close: '' };
  const opens: string[] = [];
  const closes: string[] = [];
  if (props.bold === true) { opens.push('\x1b[1m'); closes.unshift('\x1b[22m'); }
  if (props.dimColor === true) { opens.push('\x1b[2m'); closes.unshift('\x1b[22m'); }
  if (props.italic === true) { opens.push('\x1b[3m'); closes.unshift('\x1b[23m'); }
  if (props.underline === true) { opens.push('\x1b[4m'); closes.unshift('\x1b[24m'); }
  if (props.strikethrough === true) { opens.push('\x1b[9m'); closes.unshift('\x1b[29m'); }
  if (props.inverse === true) { opens.push('\x1b[7m'); closes.unshift('\x1b[27m'); }
  if (typeof props.color === 'string') {
    const mapped = COLOR_CODES[props.color];
    if (mapped !== undefined) {
      opens.push(`\x1b[${mapped}m`);
      closes.unshift('\x1b[39m');
    }
  }
  return { open: opens.join(''), close: closes.join('') };
}

function renderInlineText(node: NodeChild, rt: FiberRuntime, path: string): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    return node.map((child, idx) => renderInlineText(child, rt, `${path}.${idx}`)).join('');
  }
  const vnode = node as VNode;
  if (vnode.type === Text) {
    const inner = renderInlineText(vnode.props.children as NodeChild, rt, `${path}/T`);
    const { open, close } = styleWrappers(vnode.props);
    return open === '' || inner === '' ? inner : `${open}${inner}${close}`;
  }
  if (vnode.type === Fragment) {
    return renderInlineText(vnode.props.children as NodeChild, rt, `${path}/F`);
  }
  if (typeof vnode.type === 'function') {
    return renderNodeToLines(node, 10_000, rt, path).join('');
  }
  return '';
}

function keySegment(vnode: VNode, fallback: string): string {
  const rawKey = vnode.props.key;
  if (typeof rawKey === 'string' || typeof rawKey === 'number') return `#${String(rawKey)}`;
  return fallback;
}

function renderNodeToLines(node: NodeChild, width: number, rt: FiberRuntime, path: string): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') {
    return wrapAnsiText(String(node), width);
  }
  if (Array.isArray(node)) {
    const lines: string[] = [];
    for (let i = 0; i < node.length; i += 1) {
      lines.push(...renderNodeToLines(node[i], width, rt, `${path}.${i}`));
    }
    return lines;
  }

  const vnode = node as VNode;
  if (vnode.type === Static) {
    const staticKey = `${path}/Static${keySegment(vnode, '')}`;
    const inst = getInstance(rt, staticKey);
    const items = Array.isArray(vnode.props.items) ? vnode.props.items : [];
    const renderItem = vnode.props.children as ((item: unknown, index: number) => NodeChild) | undefined;
    if (typeof renderItem === 'function') {
      items.forEach((item, index) => {
        const key = (typeof item === 'object' && item !== null && 'id' in item)
          ? String((item as { id: unknown }).id)
          : String(index);
        if (inst.staticKeys.has(key)) return;
        inst.staticKeys.add(key);
        rt.staticLines.push(...renderNodeToLines(renderItem(item, index), width, rt, `${staticKey}/item-${key}`));
      });
    }
    return [];
  }
  if (typeof vnode.type === 'function') {
    const fnName = vnode.type.name || 'Anon';
    const childPath = `${path}/${fnName}${keySegment(vnode, '')}`;
    const inst = getInstance(rt, childPath);
    inst.cursor = 0;
    const prevInst = rt.currentInstance;
    rt.currentInstance = inst;
    let rendered: NodeChild;
    try {
      rendered = (vnode.type as (props: Record<string, unknown>) => NodeChild)(vnode.props);
    } finally {
      rt.currentInstance = prevInst;
    }
    return renderNodeToLines(rendered, width, rt, childPath);
  }
  if (vnode.type === Fragment) {
    return renderNodeToLines(vnode.props.children as NodeChild, width, rt, `${path}/F${keySegment(vnode, '')}`);
  }
  if (vnode.type === Text) {
    const inline = renderInlineText(vnode, rt, `${path}/T${keySegment(vnode, '')}`);
    if (inline === '') return [];
    const wrapMode = vnode.props.wrap;
    if (wrapMode === 'truncate-middle') {
      return [truncateAnsiMiddle(inline.split(/\r?\n/)[0] ?? '', width)];
    }
    if (wrapMode === 'truncate' || wrapMode === 'truncate-end') {
      return [truncateAnsiLine(inline.split(/\r?\n/)[0] ?? '', width)];
    }
    return wrapAnsiText(inline, width);
  }
  if (vnode.type === Box) {
    const boxPath = `${path}/B${keySegment(vnode, '')}`;
    const flexDirection = vnode.props.flexDirection === 'row' ? 'row' : 'column';
    const rawChildren = Array.isArray(vnode.props.children) ? vnode.props.children : [vnode.props.children];
    const hasLeftBorder = vnode.props.borderLeft === true && vnode.props.borderStyle !== undefined;
    const borderCols = hasLeftBorder ? 1 : 0;
    const padX = typeof vnode.props.paddingX === 'number' ? Math.max(0, vnode.props.paddingX)
      : typeof vnode.props.padding === 'number' ? Math.max(0, vnode.props.padding) : 0;
    const explicitWidth = typeof vnode.props.width === 'number' ? Math.max(1, vnode.props.width) : width;
    const boxWidth = Math.min(width, explicitWidth);
    const innerWidth = Math.max(1, boxWidth - padX * 2 - borderCols);
    const lines: string[] = [];
    if (flexDirection === 'row') {
      const parts = rawChildren
        .map((child, idx) => renderNodeToLines(child, innerWidth, rt, `${boxPath}.${idx}`).join(' '))
        .filter((p) => p !== '');
      if (parts.length > 0) lines.push(...wrapAnsiText(parts.join(' '), innerWidth));
    } else {
      for (let idx = 0; idx < rawChildren.length; idx += 1) {
        lines.push(...renderNodeToLines(rawChildren[idx], innerWidth, rt, `${boxPath}.${idx}`));
      }
    }
    const pad = padX > 0 ? ' '.repeat(padX) : '';
    const borderPrefix = (() => {
      if (!hasLeftBorder) return '';
      if (!isNoColor() && typeof vnode.props.borderColor === 'string') {
        const mapped = COLOR_CODES[vnode.props.borderColor];
        if (mapped !== undefined) return `\x1b[${mapped}m│\x1b[0m`;
      }
      return '│';
    })();
    if (pad !== '' || borderPrefix !== '') {
      return lines.map((line) => `${borderPrefix}${pad}${line}`);
    }
    return lines;
  }
  return [];
}

export interface RenderOptions {
  readonly stdout?: NodeJS.WriteStream;
  readonly stdin?: NodeJS.ReadStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly exitOnCtrlC?: boolean;
  readonly interactive?: boolean;
  readonly alternateScreen?: boolean;
  readonly patchConsole?: boolean;
}

export interface RenderInstance {
  waitUntilExit(): Promise<void>;
  waitUntilRenderFlush(): Promise<void>;
  unmount(): void;
  rerender(nextElement: VNode): void;
}

export function render(rootElement: VNode, options: RenderOptions = {}): RenderInstance {
  const stdout = options.stdout ?? process.stdout;
  const alternateScreen = options.alternateScreen ?? false;
  const exitOnCtrlC = options.exitOnCtrlC ?? true;
  const renderer = createTerminalRenderer({
    stdout,
    alternateScreen,
    relativeMainScreen: !alternateScreen,
    bracketedPaste: true,
  });

  let currentElement = rootElement;
  let unmounted = false;
  let suspended = false;
  let scheduled = false;
  let forceNextFull = false;
  let lastLines: string[] = [];
  const allStaticLines: string[] = [];
  let resolveExit!: () => void;
  let rejectExit!: (error: unknown) => void;
  const exitPromise = new Promise<void>((res, rej) => {
    resolveExit = res;
    rejectExit = rej;
  });

  const doRender = (): void => {
    if (unmounted || suspended) return;
    scheduled = false;
    rt.visited = new Set<string>();
    rt.pendingEffects = [];
    rt.staticLines = [];
    const width = Math.max(20, stdout.columns ?? 80);
    const prevActive = activeRuntime;
    activeRuntime = rt;
    let lines: string[];
    try {
      lines = renderNodeToLines(currentElement, width, rt, 'root');
    } catch (error) {
      cleanup(error);
      throw error;
    } finally {
      activeRuntime = prevActive;
      rt.currentInstance = null;
    }

    // Unmount disappeared component instances and run their cleanups in reverse order.
    for (const [path, inst] of [...rt.instances.entries()]) {
      if (rt.visited.has(path)) continue;
      for (let i = inst.hooks.length - 1; i >= 0; i -= 1) {
        inst.hooks[i]?.cleanup?.();
      }
      rt.instances.delete(path);
    }

    if (options.alternateScreen === true && rt.staticLines.length > 0) {
      allStaticLines.push(...rt.staticLines);
    }
    const forceFull = forceNextFull;
    forceNextFull = false;
    renderer.renderFrame(lines, forceFull, rt.staticLines.length > 0 ? rt.staticLines : undefined);
    lastLines = lines;

    const effects = rt.pendingEffects;
    rt.pendingEffects = [];
    try {
      for (const effect of effects) {
        effect();
      }
    } catch (error) {
      cleanup(error);
      throw error;
    }
  };

  const stdin = options.stdin;
  const parser = createInputParser();
  const utf8Decoder = new StringDecoder('utf8');
  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : utf8Decoder.write(chunk);
    const events = parser.push(text);
    for (const evt of events) {
      if (unmounted) break;
      if (evt.kind === 'paste') {
        const text = evt.text;
        for (const handler of [...rt.pasteHandlers]) handler(text);
      } else {
        if (exitOnCtrlC && evt.ctrl && evt.key === 'c') {
          cleanup();
          return;
        }
        const key: Key = {
          upArrow: evt.key === 'up',
          downArrow: evt.key === 'down',
          leftArrow: evt.key === 'left',
          rightArrow: evt.key === 'right',
          pageDown: evt.key === 'pagedown',
          pageUp: evt.key === 'pageup',
          home: evt.key === 'home',
          end: evt.key === 'end',
          return: evt.key === 'return',
          escape: evt.key === 'escape',
          ctrl: evt.ctrl,
          shift: evt.shift,
          tab: evt.key === 'tab',
          backspace: evt.key === 'backspace',
          delete: evt.key === 'delete',
          meta: evt.meta,
        };
        for (const handler of [...rt.inputHandlers]) handler(evt.text, key);
      }
      if (scheduled && !unmounted) doRender();
    }
  };

  const onResize = (): void => {
    if (unmounted || suspended) return;
    forceNextFull = true;
    rt.scheduleRender();
  };
  const stdoutEmitter = stdout as unknown as {
    on?: (event: string, listener: () => void) => unknown;
    removeListener?: (event: string, listener: () => void) => unknown;
  };
  if (typeof stdoutEmitter.on === 'function') {
    stdoutEmitter.on('resize', onResize);
  }

  const onReadable = (): void => {
    if (stdin === undefined || unmounted) return;
    while (!unmounted) {
      const chunk = stdin.read();
      if (chunk === null) break;
      onData(chunk as Buffer | string);
    }
  };

  if (stdin !== undefined) {
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.on('readable', onReadable);
  }

  const cleanup = (error?: unknown): void => {
    if (unmounted) return;
    unmounted = true;
    if (typeof stdoutEmitter.removeListener === 'function') {
      stdoutEmitter.removeListener('resize', onResize);
    }
    if (stdin !== undefined) {
      stdin.removeListener('readable', onReadable);
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(false);
      }
    }
    const allInstances = [...rt.instances.values()].reverse();
    for (const inst of allInstances) {
      for (let i = inst.hooks.length - 1; i >= 0; i -= 1) {
        inst.hooks[i]?.cleanup?.();
      }
    }
    rt.instances.clear();
    renderer.leave(alternateScreen && allStaticLines.length > 0 ? [...allStaticLines, ...lastLines] : lastLines);
    if (error !== undefined) rejectExit(error);
    else resolveExit();
  };

  const suspendTerminal = <T>(fn: () => T): T => {
    const wasRaw = stdin !== undefined && stdin.isTTY && typeof stdin.setRawMode === 'function';
    suspended = true;
    if (stdin !== undefined) {
      stdin.removeListener('readable', onReadable);
      if (wasRaw) stdin.setRawMode(false);
    }
    if (stdout.isTTY) stdout.write(CURSOR_SHOW);
    const restore = (): void => {
      suspended = false;
      if (unmounted) return;
      if (stdout.isTTY) stdout.write(CURSOR_HIDE);
      if (stdin !== undefined) {
        if (wasRaw) stdin.setRawMode(true);
        stdin.on('readable', onReadable);
      }
      forceNextFull = true;
      doRender();
    };
    try {
      const result = fn();
      if (result instanceof Promise) {
        return result.finally(restore) as T;
      }
      restore();
      return result;
    } catch (error) {
      restore();
      throw error;
    }
  };

  const rt: FiberRuntime = {
    instances: new Map<string, ComponentInstance>(),
    visited: new Set<string>(),
    currentInstance: null,
    pendingEffects: [],
    staticLines: [],
    inputHandlers: new Set<InputHandler>(),
    pasteHandlers: new Set<PasteHandler>(),
    scheduleRender: () => {
      if (unmounted || suspended || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        if (unmounted || suspended) return;
        try {
          doRender();
        } catch (error) {
          cleanup(error);
        }
      });
    },
    exit: (error?: unknown) => cleanup(error),
    suspendTerminal,
  };

  try {
    renderer.enter();
    doRender();
  } catch (error) {
    exitPromise.catch(() => {});
    cleanup(error);
    throw error;
  }

  return {
    waitUntilExit: () => exitPromise,
    waitUntilRenderFlush: () => new Promise<void>((resolveFlush) => { queueMicrotask(resolveFlush); }),
    unmount: () => cleanup(),
    rerender: (nextElement: VNode) => {
      currentElement = nextElement;
      doRender();
    },
  };
}
