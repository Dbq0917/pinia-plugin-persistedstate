import type { PiniaPluginContext, StateTree, Store, StoreGeneric } from 'pinia'
import type { Persistence, PersistenceOptions } from '../types'
import { deepOmitUnsafe, deepPickUnsafe } from 'deep-pick-omit'

const ENVELOPE_MARKER = '__pinia_plugin_persistedstate__'

interface Revision {
  version: number
  tab: string
}

interface PersistedEnvelope {
  [ENVELOPE_MARKER]: true
  revision: Revision
  state: StateTree | null
  cleared?: true
}

interface SyncMessage {
  source: string
  envelope: PersistedEnvelope
}

interface Change {
  path: string[]
  value?: unknown
  deleted?: boolean
}

interface PersistenceCoordinator {
  persist: (state: StateTree) => void
  hydrate: (runHooks?: boolean) => void
  clear: () => void
}

function createId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
    return crypto.randomUUID()

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object')
    return false

  const prototype = Reflect.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object')
    return value

  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value)
    }
    catch {}
  }

  if (Array.isArray(value))
    return value.map((item: unknown) => cloneValue(item)) as T

  const cloned: Record<string, unknown> = {}
  for (const key of Object.keys(value))
    cloned[key] = cloneValue((value as Record<string, unknown>)[key])

  return cloned as T
}

function isEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right))
    return true

  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length
      && left.every((item, index) => isEqual(item, right[index]))
  }

  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)

    return leftKeys.length === rightKeys.length
      && leftKeys.every(key => hasOwn(right, key) && isEqual(left[key], right[key]))
  }

  return false
}

function diffState(before: unknown, after: unknown, path: string[] = []): Change[] {
  if (isEqual(before, after))
    return []

  if (isPlainObject(before) && isPlainObject(after)) {
    const changes: Change[] = []
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])

    for (const key of keys) {
      if (!hasOwn(after, key)) {
        changes.push({ path: [...path, key], deleted: true })
      }
      else if (!hasOwn(before, key)) {
        changes.push({ path: [...path, key], value: cloneValue(after[key]) })
      }
      else {
        changes.push(...diffState(before[key], after[key], [...path, key]))
      }
    }

    return changes
  }

  return [{ path, value: cloneValue(after) }]
}

function isArrayIndex(key: string) {
  return /^\d+$/.test(key)
}

function isSafeKey(key: string) {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

function setPath(target: StateTree, path: string[], value: unknown) {
  let current = target

  for (let index = 0; index < path.length; index++) {
    const key = path[index]
    if (key === undefined || !isSafeKey(key))
      return

    if (index === path.length - 1) {
      current[key] = cloneValue(value)
      return
    }

    const nextKey = path[index + 1]
    if (!isPlainObject(current[key]) && !Array.isArray(current[key]))
      current[key] = isArrayIndex(nextKey ?? '') ? [] : {}

    current = current[key] as StateTree
  }
}

function deletePath(target: StateTree, path: string[]) {
  let current = target

  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index]
    if (
      key === undefined
      || !isSafeKey(key)
      || (!isPlainObject(current[key]) && !Array.isArray(current[key]))
    ) {
      return
    }

    current = current[key] as StateTree
  }

  const key = path[path.length - 1]
  if (key && isSafeKey(key))
    delete current[key]
}

function applyChanges(base: StateTree | null, changes: Change[]): StateTree {
  let result = cloneValue(base ?? {})

  for (const change of changes) {
    if (change.path.length === 0) {
      result = change.deleted ? {} : cloneValue(change.value) as StateTree
      continue
    }

    if (change.deleted)
      deletePath(result, change.path)
    else
      setPath(result, change.path, change.value)
  }

  return result
}

function mergeConcurrent(
  local: StateTree,
  remote: StateTree,
  preferRemote: boolean,
): StateTree {
  if (isPlainObject(local) && isPlainObject(remote)) {
    const preferred = preferRemote ? remote : local
    const fallback = preferRemote ? local : remote
    const result: StateTree = {}

    for (const key of new Set([...Object.keys(preferred), ...Object.keys(fallback)])) {
      if (!hasOwn(preferred, key))
        continue

      if (!hasOwn(fallback, key)) {
        const preferredValue: unknown = preferred[key]
        result[key] = cloneValue(preferredValue)
        continue
      }

      const preferredValue: unknown = preferred[key]
      const fallbackValue: unknown = fallback[key]

      if (isPlainObject(preferredValue) && isPlainObject(fallbackValue)) {
        result[key] = mergeConcurrent(
          preferredValue as StateTree,
          fallbackValue as StateTree,
          preferRemote,
        )
      }
      else {
        const preferredSource = preferRemote ? remote : local
        const preferredValue: unknown = preferredSource[key]
        result[key] = cloneValue(preferredValue)
      }
    }

    return result
  }

  return cloneValue(preferRemote ? remote : local)
}

function compareRevision(left: Revision, right: Revision) {
  if (left.version !== right.version)
    return left.version - right.version

  if (left.tab === right.tab)
    return 0

  return left.tab > right.tab ? 1 : -1
}

function isRevision(value: unknown): value is Revision {
  return isPlainObject(value)
    && typeof value.version === 'number'
    && Number.isSafeInteger(value.version)
    && value.version >= 0
    && typeof value.tab === 'string'
}

function isEnvelope(value: unknown): value is PersistedEnvelope {
  return isPlainObject(value)
    && value[ENVELOPE_MARKER] === true
    && isRevision(value.revision)
    && 'state' in value
}

function selectState(state: StateTree, persistence: Persistence): StateTree {
  const picked = persistence.pick
    ? deepPickUnsafe(state, persistence.pick)
    : state
  const omitted = persistence.omit
    ? deepOmitUnsafe(picked, persistence.omit)
    : picked

  return cloneValue(omitted) as StateTree
}

function decodeEnvelope(raw: string, persistence: Persistence): PersistedEnvelope {
  const deserialized = persistence.serializer.deserialize(raw)

  if (isEnvelope(deserialized))
    return deserialized

  return {
    [ENVELOPE_MARKER]: true,
    revision: { version: 0, tab: '' },
    state: deserialized,
  }
}

function encodeEnvelope(envelope: PersistedEnvelope, persistence: Persistence) {
  return persistence.serializer.serialize(envelope as unknown as StateTree)
}

function createCoordinator(
  context: PiniaPluginContext,
  store: Store,
  persistence: Persistence,
): PersistenceCoordinator {
  const { storage, key, debug } = persistence
  const tab = createId()
  const source = `${tab}:${createId()}`
  let revision: Revision = { version: 0, tab: '' }
  let version = 0
  let applying = false
  const initialState = selectState(store.$state, persistence)
  let baseState = cloneValue(initialState)
  let channel: BroadcastChannel | undefined
  let ownEnvelope: PersistedEnvelope | undefined

  const report = (error: unknown) => {
    if (debug)
      console.error('[pinia-plugin-persistedstate]', error)
  }

  const readEnvelope = () => {
    try {
      const raw = storage.getItem(key)
      return raw === null ? undefined : decodeEnvelope(raw, persistence)
    }
    catch (error) {
      report(error)
      return undefined
    }
  }

  const writeEnvelope = (envelope: PersistedEnvelope) => {
    try {
      storage.setItem(key, encodeEnvelope(envelope, persistence))
      return true
    }
    catch (error) {
      report(error)
      return false
    }
  }

  const patchStore = (state: StateTree) => {
    applying = true
    try {
      store.$patch(state)
    }
    finally {
      applying = false
    }
  }

  const broadcast = (envelope: PersistedEnvelope) => {
    try {
      channel?.postMessage({ source, envelope } as SyncMessage)
    }
    catch (error) {
      report(error)
    }
  }

  const rememberState = (envelope: PersistedEnvelope) => {
    baseState = selectState(store.$state, persistence)
    revision = envelope.revision
    version = Math.max(version, envelope.revision.version)
  }

  const applyRemote = (envelope: PersistedEnvelope) => {
    if (envelope.state)
      patchStore(envelope.state)

    rememberState(envelope)
  }

  const observeClear = (clearRevision: Revision) => {
    patchStore(cloneValue(initialState))
    revision = clearRevision
    version = Math.max(version, clearRevision.version)
    baseState = cloneValue(initialState)
  }

  const nextRevision = (observed?: Revision): Revision => {
    version = Math.max(version, observed?.version ?? 0) + 1
    return { version, tab }
  }

  const persist = (state: StateTree) => {
    if (applying)
      return

    try {
      const localState = selectState(state, persistence)
      const localChanges = diffState(baseState, localState)
      const remote = readEnvelope()
      const remoteOrder = remote
        ? compareRevision(remote.revision, revision)
        : -1

      if (remote?.cleared && remoteOrder > 0) {
        observeClear(remote.revision)
        return
      }

      let canonical = cloneValue(baseState)

      if (remote && !remote.cleared && remoteOrder >= 0) {
        canonical = cloneValue(remote.state ?? {})
        revision = remote.revision
        version = Math.max(version, remote.revision.version)
      }
      else if (remote?.cleared && remoteOrder >= 0) {
        canonical = cloneValue(initialState)
      }

      const merged = applyChanges(canonical, localChanges)
      const next = nextRevision(remote?.revision)
      const envelope: PersistedEnvelope = {
        [ENVELOPE_MARKER]: true,
        revision: next,
        state: merged,
      }

      if (!writeEnvelope(envelope))
        return

      ownEnvelope = envelope
      revision = next
      baseState = cloneValue(merged)

      if (!isEqual(localState, merged))
        patchStore(merged)

      broadcast(envelope)
    }
    catch (error) {
      report(error)
    }
  }

  const hydrate = (runHooks = true) => {
    try {
      if (runHooks)
        persistence.beforeHydrate?.(context)

      const remote = readEnvelope()

      if (remote && compareRevision(remote.revision, revision) >= 0) {
        if (remote.cleared) {
          observeClear(remote.revision)
        }
        else {
          const hydrated = persistence.pick || persistence.omit
            ? selectState(remote.state ?? {}, persistence)
            : cloneValue(remote.state ?? {})

          patchStore(hydrated)
          rememberState({
            [ENVELOPE_MARKER]: true,
            revision: remote.revision,
            state: hydrated,
          })
        }
      }

      if (runHooks)
        persistence.afterHydrate?.(context)
    }
    catch (error) {
      report(error)
    }
  }

  const receive = (message: SyncMessage | PersistedEnvelope) => {
    try {
      const envelope = 'envelope' in message ? message.envelope : message
      const origin = 'envelope' in message ? message.source : undefined

      if (origin === source)
        return

      if (
        !origin
        && ownEnvelope
        && compareRevision(envelope.revision, ownEnvelope.revision) === 0
        && Boolean(envelope.cleared) === Boolean(ownEnvelope.cleared)
        && isEqual(envelope.state, ownEnvelope.state)
      ) {
        return
      }

      const comparison = compareRevision(envelope.revision, revision)
      if (comparison < 0)
        return

      if (envelope.cleared) {
        if (comparison > 0 || envelope.revision.tab >= tab)
          observeClear(envelope.revision)
        return
      }

      if (comparison === 0) {
        const localState = selectState(store.$state, persistence)
        const remoteState = envelope.state ?? {}
        const preferRemote = envelope.revision.tab >= tab
        const merged = mergeConcurrent(localState, remoteState, preferRemote)
        const winningRevision: Revision = {
          version: envelope.revision.version,
          tab: preferRemote ? envelope.revision.tab : tab,
        }
        const winningEnvelope: PersistedEnvelope = {
          [ENVELOPE_MARKER]: true,
          revision: winningRevision,
          state: merged,
        }

        if (!isEqual(localState, merged))
          patchStore(merged)

        baseState = cloneValue(merged)
        revision = winningRevision
        version = Math.max(version, revision.version)
        if (!isEqual(merged, remoteState) || revision.tab !== envelope.revision.tab) {
          if (writeEnvelope(winningEnvelope)) {
            ownEnvelope = winningEnvelope
            broadcast(winningEnvelope)
          }
        }

        return
      }

      applyRemote(envelope)
    }
    catch (error) {
      report(error)
    }
  }

  const clear = () => {
    try {
      const remote = readEnvelope()
      const next = nextRevision(remote?.revision)
      const envelope: PersistedEnvelope = {
        [ENVELOPE_MARKER]: true,
        revision: next,
        state: null,
        cleared: true,
      }

      if (!writeEnvelope(envelope))
        return

      ownEnvelope = envelope
      observeClear(next)
      broadcast(envelope)
    }
    catch (error) {
      report(error)
    }
  }

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(`pinia-plugin-persistedstate:${key}`)
      channel.onmessage = event => receive(event.data as SyncMessage)
    }
    catch (error) {
      report(error)
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const webStorage: unknown = storage
      const usesWebStorage = webStorage === window.localStorage
        || webStorage === window.sessionStorage

      if (usesWebStorage) {
        window.addEventListener('storage', (event) => {
          if (event.key !== null && event.key !== key)
            return

          if (event.newValue === null) {
            clear()
            return
          }

          try {
            receive(decodeEnvelope(event.newValue, persistence))
          }
          catch (error) {
            report(error)
          }
        })
      }

      // Retry and reconcile accumulated local edits once connectivity returns.
      window.addEventListener('online', () => persist(store.$state))
    }
    catch (error) {
      report(error)
    }
  }

  return { persist, hydrate, clear }
}

export function createPersistence(
  context: PiniaPluginContext,
  optionsParser: (p: PersistenceOptions) => Persistence,
  auto: boolean,
) {
  const { pinia, store, options: { persist = auto } } = context

  if (!persist)
    return

  // HMR handling, ignore stores created as 'hot' stores
  if (!(store.$id in pinia.state.value)) {
    // @ts-expect-error `_s` is a stripped @internal
    const originalStore = (pinia._s as Map<string, StoreGeneric>).get(store.$id.replace('__hot:', ''))
    if (originalStore)
      void Promise.resolve().then(() => originalStore.$persist())
    return
  }

  const persistenceOptions = Array.isArray(persist)
    ? persist
    : persist === true
      ? [{}]
      : [persist]

  const persistences = persistenceOptions.map(optionsParser)
  const coordinators = persistences.map(p => createCoordinator(context, store, p))

  store.$hydrate = ({ runHooks = true } = {}) => {
    coordinators.forEach(coordinator => coordinator.hydrate(runHooks))
  }

  store.$persist = () => {
    coordinators.forEach(coordinator => coordinator.persist(store.$state))
  }

  store.$clear = () => {
    coordinators.forEach(coordinator => coordinator.clear())
  }

  store.$clearPersistedState = () => {
    coordinators.forEach(coordinator => coordinator.clear())
  }

  // Hydrate every persistence before subscribing so one persistence doesn't
  // observe another persistence's hydration patch as a local edit.
  coordinators.forEach(coordinator => coordinator.hydrate())

  coordinators.forEach((coordinator) => {
    store.$subscribe(
      (_mutation, state) => coordinator.persist(state),
      { detached: true },
    )
  })
}
