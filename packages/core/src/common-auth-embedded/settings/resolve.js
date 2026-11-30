import { isJsonObject, } from './descriptors.js';
import { defineSettingsKey } from './parse.js';
function valueAtLevel(declaration, name, snapshot, options) {
    if (!snapshot || !Object.hasOwn(snapshot.settings, name))
        return undefined;
    const value = snapshot.settings[name];
    const { overrides } = declaration;
    const { model, host } = options;
    const isolated = overrides?.isolatedHosts?.includes(host);
    if (overrides === undefined || !isJsonObject(value)) {
        return isolated ? undefined : value;
    }
    if (overrides.model &&
        model !== undefined &&
        model !== 'default' &&
        model !== 'opencode' &&
        model !== 'pi' &&
        Object.hasOwn(value, model)) {
        return value[model];
    }
    if (overrides.host &&
        (host === 'opencode' || host === 'pi') &&
        Object.hasOwn(value, host)) {
        return value[host];
    }
    return !isolated && Object.hasOwn(value, 'default')
        ? value.default
        : undefined;
}
/** Snapshot validation has already removed unusable values and unknown fields. */
function resolveValue(descriptor, levels) {
    const first = levels.find((value) => value !== undefined);
    if (descriptor.kind !== 'object' || first === undefined)
        return first;
    const result = {};
    for (const [key, field] of Object.entries(descriptor.fields)) {
        const candidates = levels.map((value) => isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);
        const resolved = resolveValue(field, candidates);
        if (resolved === undefined)
            return undefined;
        defineSettingsKey(result, key, resolved);
    }
    return result;
}
export function resolveSetting(definition, name, options, snapshots = {}) {
    if (!Object.hasOwn(definition.settings, name)) {
        throw new TypeError(`Undeclared setting: ${name}`);
    }
    const declaration = definition.settings[name];
    const levels = [];
    if (declaration.project === 'allowed' && options.project !== undefined) {
        levels.push(valueAtLevel(declaration, name, snapshots.project, options));
    }
    levels.push(valueAtLevel(declaration, name, snapshots.user, options));
    if (options.fallback !== false)
        levels.push(declaration.default);
    // Clone even a whole-list or whole-record winner so callers cannot mutate it.
    return structuredClone(resolveValue(declaration.value, levels));
}
