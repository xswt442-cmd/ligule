/**
 * Layered Profile / Bundle assembly model with v0.1.4 compatibility mapping.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { createHash } from 'node:crypto';
import type { ConfigSnapshot } from '../kernel/config.js';
import type { Plugin } from '../kernel/assembly.js';
import type { ExtensionDiagnostic } from '../kernel/extensions.js';
import type { Kernel } from '../kernel/kernel.js';
import { KernelError } from '../kernel/error.js';
import type { ServiceToken } from './container.js';

/**
 * Assembly precedence layers from lowest to highest priority.
 *
 * @experimental
 */
export const PROFILE_LAYERS = ['shipped', 'user', 'profile', 'override'] as const;

/**
 * Assembly layer name.
 *
 * @experimental
 */
export type ProfileLayer = (typeof PROFILE_LAYERS)[number];

/**
 * Service provider entry contributed by a bundle or layer.
 *
 * @experimental
 */
export interface ProfileServiceEntry<T = unknown> {
  readonly token: ServiceToken<T>;
  readonly value: T;
  readonly source?: string;
  readonly digest?: string;
  readonly dispose?: () => void;
}

/**
 * Reusable bundle of services, kernel plugins, mode fragments, and default config.
 *
 * @experimental
 */
export interface RuntimeBundle {
  readonly id: string;
  readonly layer: ProfileLayer;
  readonly source?: string;
  readonly digest?: string;
  readonly services?: readonly ProfileServiceEntry[];
  readonly plugins?: readonly Plugin<Kernel>[];
  readonly modes?: readonly string[];
  readonly defaults?: Record<string, unknown>;
}

/**
 * Named composition of bundles.
 *
 * @experimental
 */
export interface RuntimeProfile {
  readonly name: string;
  readonly bundles: readonly RuntimeBundle[];
  readonly description?: string;
}

/**
 * Diagnostic emitted while resolving or checking profile layers.
 *
 * @experimental
 */
export interface ProfileDiagnostic {
  readonly code: string;
  readonly layer: ProfileLayer | 'project';
  readonly source?: string;
  readonly detail: string;
}

/**
 * Resolved view of a single service token showing which layer won.
 *
 * @experimental
 */
export interface ResolvedServiceDescriptor {
  readonly id: string;
  readonly layer: ProfileLayer;
  readonly bundleId: string;
  readonly source?: string;
  readonly digest?: string;
}

/**
 * Read-only inspection snapshot of the effective profile assembly.
 *
 * @experimental
 */
export interface ProfileAssemblyInspection {
  readonly profile: string;
  readonly layers: readonly ProfileLayer[];
  readonly bundles: readonly {
    readonly id: string;
    readonly layer: ProfileLayer;
    readonly source?: string;
    readonly digest?: string;
    readonly serviceCount: number;
    readonly pluginCount: number;
  }[];
  readonly services: readonly ResolvedServiceDescriptor[];
  readonly plugins: readonly {
    readonly name: string;
    readonly layer: ProfileLayer;
    readonly bundleId: string;
    readonly source?: string;
    readonly digest?: string;
  }[];
  readonly modes: readonly string[];
  readonly diagnostics: readonly ProfileDiagnostic[];
}

/**
 * Result of resolving a profile across the four assembly layers.
 *
 * @experimental
 */
export interface ResolvedProfileAssembly {
  readonly profile: string;
  readonly services: readonly (ProfileServiceEntry & { readonly layer: ProfileLayer; readonly bundleId: string })[];
  readonly plugins: readonly (Plugin<Kernel> & { readonly layer: ProfileLayer; readonly bundleId: string; readonly source?: string; readonly digest?: string })[];
  readonly modes: readonly string[];
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly diagnostics: readonly ProfileDiagnostic[];
  inspect(): ProfileAssemblyInspection;
}

/**
 * Compute a stable SHA-256 hex digest for bundle or extension content tracking.
 *
 * @experimental
 */
export function computeContentDigest(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function layerRank(layer: ProfileLayer): number {
  const rank = PROFILE_LAYERS.indexOf(layer);
  if (rank < 0) throw new KernelError('runtime_profile_layer_invalid', { detail: String(layer) });
  return rank;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reject project-layer declarations that attempt to load executable plugins or bundles.
 *
 * @experimental
 */
export function checkProjectLayerExecutableDeclarations(
  projectConfig: unknown,
  source = 'project-config',
): ProfileDiagnostic[] {
  const diagnostics: ProfileDiagnostic[] = [];
  if (!isPlainRecord(projectConfig)) return diagnostics;
  for (const key of ['extensions', 'bundles', 'plugins'] as const) {
    const value = projectConfig[key];
    if (value === undefined) continue;
    const hasEntries = Array.isArray(value)
      ? value.length > 0
      : isPlainRecord(value)
        ? Object.keys(value).length > 0
        : Boolean(value);
    if (!hasEntries) continue;
    diagnostics.push({
      code: key === 'extensions' ? 'project_extension_forbidden' : `project_${key}_forbidden`,
      layer: 'project',
      source,
      detail: `project layer cannot implicitly load executable ${key}`,
    });
  }
  return diagnostics;
}

/**
 * Resolve bundles according to `shipped -> user -> profile -> override` precedence.
 * Higher layers override earlier service tokens, plugin names, and config defaults.
 *
 * @experimental
 */
export function resolveProfileAssembly(
  profile: RuntimeProfile,
  extraDiagnostics: readonly ProfileDiagnostic[] = [],
): ResolvedProfileAssembly {
  if (!profile || typeof profile.name !== 'string' || profile.name.trim() === '') {
    throw new KernelError('runtime_profile_name_required');
  }
  const diagnostics: ProfileDiagnostic[] = [...extraDiagnostics];
  const sortedBundles = [...profile.bundles].sort((a, b) => layerRank(a.layer) - layerRank(b.layer));

  const services = new Map<symbol, ProfileServiceEntry & { readonly layer: ProfileLayer; readonly bundleId: string }>();
  const serviceOrder: symbol[] = [];
  const plugins = new Map<string, Plugin<Kernel> & { readonly layer: ProfileLayer; readonly bundleId: string; readonly source?: string; readonly digest?: string }>();
  const pluginOrder: string[] = [];
  const modeSet = new Set<string>();
  const defaults: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

  const bundleDigests = new Map<string, string>();
  for (const bundle of sortedBundles) {
    if (!bundle || typeof bundle.id !== 'string' || bundle.id.trim() === '') {
      throw new KernelError('runtime_bundle_id_required');
    }
    layerRank(bundle.layer);
    const bundleDigest = bundle.digest ?? computeContentDigest(
      JSON.stringify({
        id: bundle.id,
        layer: bundle.layer,
        source: bundle.source ?? null,
        services: (bundle.services ?? []).map((entry) => entry.token.id),
        plugins: (bundle.plugins ?? []).map((plugin) => plugin.name),
        modes: bundle.modes ?? [],
      }),
    );
    bundleDigests.set(`${bundle.layer}:${bundle.id}`, bundleDigest);

    for (const entry of bundle.services ?? []) {
      const key = entry.token.key;
      if (!services.has(key)) serviceOrder.push(key);
      services.set(key, {
        ...entry,
        digest: entry.digest ?? bundleDigest,
        layer: bundle.layer,
        bundleId: bundle.id,
        source: entry.source ?? bundle.source,
      });
    }

    for (const plugin of bundle.plugins ?? []) {
      if (!plugins.has(plugin.name)) pluginOrder.push(plugin.name);
      plugins.set(plugin.name, {
        ...plugin,
        layer: bundle.layer,
        bundleId: bundle.id,
        source: bundle.source,
        digest: bundleDigest,
      });
    }

    for (const mode of bundle.modes ?? []) {
      if (typeof mode === 'string' && mode !== '') modeSet.add(mode);
    }

    if (bundle.defaults !== undefined && isPlainRecord(bundle.defaults)) {
      for (const [key, value] of Object.entries(bundle.defaults)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        defaults[key] = value;
      }
    }
  }

  const resolvedServices = serviceOrder.map((key) => services.get(key)!);
  const resolvedPlugins = pluginOrder.map((name) => plugins.get(name)!);
  const resolvedModes = [...modeSet];
  const frozenDefaults = Object.freeze({ ...defaults });

  const inspect = (): ProfileAssemblyInspection => ({
    profile: profile.name,
    layers: [...PROFILE_LAYERS],
    bundles: sortedBundles.map((bundle) => ({
      id: bundle.id,
      layer: bundle.layer,
      ...(bundle.source === undefined ? {} : { source: bundle.source }),
      digest: bundleDigests.get(`${bundle.layer}:${bundle.id}`) ?? computeContentDigest(bundle.id),
      serviceCount: bundle.services?.length ?? 0,
      pluginCount: bundle.plugins?.length ?? 0,
    })),
    services: resolvedServices.map((entry) => ({
      id: entry.token.id,
      layer: entry.layer,
      bundleId: entry.bundleId,
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(entry.digest === undefined ? {} : { digest: entry.digest }),
    })),
    plugins: resolvedPlugins.map((plugin) => ({
      name: plugin.name,
      layer: plugin.layer,
      bundleId: plugin.bundleId,
      ...(plugin.source === undefined ? {} : { source: plugin.source }),
      ...(plugin.digest === undefined ? {} : { digest: plugin.digest }),
    })),
    modes: [...resolvedModes],
    diagnostics: [...diagnostics],
  });

  return {
    profile: profile.name,
    services: resolvedServices,
    plugins: resolvedPlugins,
    modes: resolvedModes,
    defaults: frozenDefaults,
    diagnostics,
    inspect,
  };
}

/**
 * Input for mapping a v0.1.4 config/mode/extension environment to the default Profile.
 *
 * @experimental
 */
export interface LegacyEnvironmentProfileInput {
  readonly profileName?: string;
  readonly config?: ConfigSnapshot;
  readonly modeName?: string;
  readonly extensionPaths?: readonly string[];
  readonly extensionDiagnostics?: readonly ExtensionDiagnostic[];
  readonly projectLayerConfig?: unknown;
  readonly shippedServices?: readonly ProfileServiceEntry[];
  readonly shippedPlugins?: readonly Plugin<Kernel>[];
}

/**
 * Map a v0.1.4 configuration snapshot, active mode, and extension declarations
 * into a layered `RuntimeProfile` without mutating legacy inputs.
 *
 * @experimental
 */
export function buildProfileFromLegacyEnvironment(
  input: LegacyEnvironmentProfileInput,
): { readonly profile: RuntimeProfile; readonly diagnostics: readonly ProfileDiagnostic[] } {
  const diagnostics: ProfileDiagnostic[] = [];
  for (const diag of input.extensionDiagnostics ?? []) {
    diagnostics.push({
      code: diag.code,
      layer: 'project',
      source: diag.path,
      detail: diag.detail,
    });
  }
  diagnostics.push(...checkProjectLayerExecutableDeclarations(input.projectLayerConfig));

  const bundles: RuntimeBundle[] = [
    {
      id: 'shipped:default',
      layer: 'shipped',
      source: 'built-in',
      services: input.shippedServices ?? [],
      plugins: input.shippedPlugins ?? [],
      modes: input.modeName !== undefined ? [input.modeName] : ['default'],
    },
  ];

  if (input.config !== undefined) {
    bundles.push({
      id: 'user:config',
      layer: 'user',
      source: 'config.toml',
      digest: computeContentDigest(JSON.stringify(input.config)),
      defaults: { ...input.config },
    });
  }

  if (input.extensionPaths !== undefined && input.extensionPaths.length > 0) {
    bundles.push({
      id: 'user:extensions',
      layer: 'user',
      source: 'extensions',
      digest: computeContentDigest(JSON.stringify([...input.extensionPaths].sort())),
    });
  }

  return {
    profile: {
      name: input.profileName ?? 'default',
      description: 'Mapped from v0.1.4 config, mode, and extension declarations',
      bundles,
    },
    diagnostics,
  };
}
