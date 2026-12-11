import type { EntityId, ComponentType } from '../types';
import { Entity, EntityEvents } from '../Entity/Entity';
import { System } from '../System/System';
import type { ISystemQuery, SystemConstructor } from '../System/System';
import { EventBus } from '../EventBus/EventBus';
import type { UnsubscribeFn } from '../EventBus/EventBus';
import { SceneLoader } from '../SceneLoader/SceneLoader';
import type { RendererAdapter } from '../../Renderer/types';
import { RaceDetector } from '../Race/RaceDetector';
import { withRaceTracking } from '../../Renderer/raceTrackingAdapter';

/**
 * Canonical lifecycle event names emitted by the World. Listeners (viz panels,
 * debuggers, spawners) should import these constants rather than hardcoding the
 * strings, so a rename can't silently desync emitter and listener.
 */
export const WorldEvents = {
  ENTITY_CREATED: 'world.entity.created',
  ENTITY_REMOVED: 'world.entity.removed',
} as const;

/**
 * Configuration options for creating a World.
 */
export interface IWorldOptions {
  /** Maximum number of entities allowed (default: 10000) */
  maxEntities?: number;
  /** EventBus instance to use (creates new one if not provided) */
  eventBus?: EventBus;
  /** SceneLoader instance for loading scenes into this world */
  sceneLoader?: SceneLoader;
  /** Active renderer adapter — systems read `world.renderer` to create 3D objects */
  renderer?: RendererAdapter;
  /**
   * Enable race detection (event + adapter-handle writes). When true, the
   * World wraps the renderer in a tracking Proxy and the EventBus records
   * emit source Systems. Warnings go to console.warn. Defaults to dev
   * builds (`import.meta.env.DEV` / `NODE_ENV !== 'production'`).
   */
  detectRaces?: boolean;
  /**
   * Also detect component-field races — two Systems writing the same
   * component field on one entity in a frame (the "one component silently
   * loses" case a bare field assignment hides from the event/adapter ledgers).
   * Heavier: snapshots + diffs each System's query entities around onUpdate.
   * Off by default even in dev; turn on while chasing a suspected race.
   * Requires `detectRaces` (dev default) to be on.
   */
  detectComponentRaces?: boolean;
}

/**
 * Options for an entity pool registered via {@link World.registerPool}.
 *
 * Pooling turns per-spawn `createEntity` / per-death `removeEntity` churn into
 * a fixed, pre-allocated set of entities reused via the `active` flag: a pooled
 * entity is "removed from play" (parked, `active = false`) instead of destroyed,
 * keeping the entity and its renderer resources alive for the next spawn.
 */
export interface EntityPoolOptions {
  /** Number of entities to pre-allocate. Caps the concurrent live count. */
  size: number;
  /**
   * Build one pooled entity's components. Runs once per slot at registration,
   * while the entity is active (so resource-owning systems create their
   * meshes/handles), before it's parked.
   */
  build: (entity: Entity) => void;
  /**
   * Reset a recycled entity to spawn state. Runs on each `acquire`, just before
   * the entity re-enters play. Receives the `data` passed to `acquire`. Use it
   * to set position, HP, etc. — never to add/remove components.
   */
  reset?: (entity: Entity, data?: unknown) => void;
}

interface EntityPoolRuntime {
  reset?: (entity: Entity, data?: unknown) => void;
  /** Parked entities available to acquire. */
  free: Entity[];
  /** Live entities in acquisition order (oldest first) — for recycling. */
  active: Entity[];
}

/**
 * Pure dev-mode resolution. Prefers a bundler's `import.meta.env.DEV` flag;
 * falls back to `process.env.NODE_ENV`; defaults to dev when neither is
 * available (the safer default — race detection on rather than silently off).
 * Exported for testing; production callers use {@link isDev}.
 */
export function resolveIsDev(
  importMetaEnv: { DEV?: boolean } | undefined,
  proc: { env?: { NODE_ENV?: string } } | undefined,
): boolean {
  if (importMetaEnv && typeof importMetaEnv.DEV === 'boolean') return importMetaEnv.DEV;
  if (proc && proc.env) {
    return proc.env.NODE_ENV !== 'production';
  }
  return true;
}

function isDev(): boolean {
  let env: { DEV?: boolean } | undefined;
  try {
    env = (import.meta as unknown as { env?: { DEV?: boolean } }).env;
  } catch { /* no import.meta in this runtime */ }
  let proc: { env?: { NODE_ENV?: string } } | undefined;
  try {
    proc = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process;
  } catch { /* no process */ }
  return resolveIsDev(env, proc);
}

/**
 * World - The main container and orchestrator for ECS.
 *
 * The World is the heart of the ECS framework. It:
 * - Manages all entities and their lifecycle
 * - Holds and updates all systems
 * - Owns the EventBus for communication
 * - Handles pause/resume functionality
 * - Automatically routes entities to matching systems
 *
 * Typical usage:
 * ```typescript
 * const world = new World();
 *
 * // Add systems (order determined by priority)
 * world.addSystem(new InputSystem(world.getEventBus()));
 * world.addSystem(new MovementSystem(world.getEventBus()));
 * world.addSystem(new RenderSystem(world.getEventBus()));
 *
 * // Create entities
 * const player = world.createEntity("player");
 * player.add(new Position(0, 0));
 * player.add(new Velocity(0, 0));
 *
 * // Game loop
 * function gameLoop(deltaTime) {
 *   world.update(deltaTime);
 *   requestAnimationFrame(gameLoop);
 * }
 * ```
 */
export class World {
  /**
   * Map of all entities in this world, keyed by ID.
   */
  private entities: Map<EntityId, Entity> = new Map();

  /**
   * All systems in this world, sorted by priority (highest first).
   */
  private systems: System[] = [];

  /**
   * The EventBus used for all communication in this world.
   */
  protected eventBus: EventBus;

  /**
   * Whether the world is currently running (update loop active).
   */
  private running: boolean = false;

  /**
   * Whether the world is paused. Paused worlds skip pauseable systems.
   */
  private _paused: boolean = false;

  /**
   * How fast game time runs: every system's `dt` is the frame's real time
   * times this. 1 is real time, 4 is four times as fast (a long walk across
   * town, a day going by), 0.5 is slow motion. Never below 0.
   */
  get timeScale(): number {
    return this._timeScale;
  }
  set timeScale(v: number) {
    const next = Number.isFinite(v) && v > 0 ? v : 0;
    if (next === this._timeScale) return;
    this._timeScale = next;
    this.eventBus.emit('world.timeScale', { world: this, timeScale: next });
  }
  private _timeScale = 1;

  /**
   * Maximum number of entities allowed in this world.
   */
  private maxEntities: number;

  /**
   * Event subscriptions to clean up on destroy.
   */
  private subscriptions: UnsubscribeFn[] = [];

  /**
   * Whether initialize() has been called.
   */
  private _initialized: boolean = false;

  /**
   * Optional SceneLoader for loading scene definitions.
   */
  private _sceneLoader?: SceneLoader;

  /** Registered entity pools, keyed by name. */
  private pools: Map<string, EntityPoolRuntime> = new Map();

  /** Reverse lookup: entity id -> pool name (for release-on-removeEntity). */
  private entityPoolName: Map<EntityId, string> = new Map();
  /** Entities inside destroyEntity's teardown — see onComponentChanged. */
  private destroying = new Set<EntityId>();

  /**
   * Active renderer adapter. Systems read this to create meshes, lights, and
   * cameras. Remains undefined until a renderer-using Game sets it.
   */
  public renderer?: RendererAdapter;

  /**
   * Race detector. Present only when detectRaces is enabled (dev default).
   * System.update() uses it to attribute emits and adapter writes to the
   * currently-running System.
   */
  public raceDetector?: RaceDetector;

  /**
   * Create a new World.
   *
   * @param options - Configuration options
   */
  constructor(options: IWorldOptions = {}) {
    this.maxEntities = options.maxEntities || 10000;
    this.eventBus = options.eventBus || new EventBus();
    this._sceneLoader = options.sceneLoader;

    const detect = options.detectRaces ?? isDev();
    if (detect) {
      this.raceDetector = new RaceDetector();
      // Component-field race detection is the heavier, opt-in tier (snapshot +
      // diff each tracked entity around every onUpdate) — only on when asked.
      this.raceDetector.componentTracking = options.detectComponentRaces ?? false;
      this.eventBus.setRaceDetector(this.raceDetector);
      this.renderer = options.renderer
        ? withRaceTracking(options.renderer, this.raceDetector)
        : undefined;
    } else {
      this.renderer = options.renderer;
    }

    this.setupEventListeners();
  }

  /**
   * Whether this world has been initialized.
   */
  get initialized(): boolean {
    return this._initialized;
  }

  /**
   * Whether this world is currently paused.
   */
  get paused(): boolean {
    return this._paused;
  }

  /**
   * Get the associated SceneLoader.
   */
  get sceneLoader(): SceneLoader | undefined {
    return this._sceneLoader;
  }

  /**
   * Set the SceneLoader for this world.
   */
  set sceneLoader(loader: SceneLoader | undefined) {
    this._sceneLoader = loader;
  }

  /**
   * Pause the world. Pauseable systems will stop updating.
   * Emits "world.paused" event.
   */
  pause(): void {
    if (!this._paused) {
      this._paused = true;
      this.eventBus.emit('world.paused', { world: this });
    }
  }

  /**
   * Resume the world after pausing.
   * Emits "world.resumed" event.
   */
  resume(): void {
    if (this._paused) {
      this._paused = false;
      this.eventBus.emit('world.resumed', { world: this });
    }
  }

  /**
   * Toggle pause state.
   */
  togglePause(): void {
    if (this._paused) {
      this.resume();
    } else {
      this.pause();
    }
  }

  /**
   * Get the EventBus for this world.
   * Use this to emit events or subscribe to system communications.
   */
  getEventBus(): EventBus {
    return this.eventBus;
  }

  /**
   * Set up internal event listeners for automatic entity routing.
   *
   * The World listens for entity changes (component added/removed,
   * tag added/removed, activated/deactivated) and automatically
   * updates which systems track which entities.
   */
  private setupEventListeners(): void {
    // Subscribe to the specific entity-lifecycle events by name rather than a
    // wildcard. A single `'*'` listener forces EVERY emit in the game off the
    // EventBus fast path (it must allocate a wrapper object per emit); named
    // subscriptions keep the fast path intact. The entity travels in the
    // payload (`data.entity`), so there is no event-type string to parse.
    const refreshMembership = (data: { entity?: Entity }) => {
      if (data?.entity) this.onComponentChanged(data.entity);
    };
    this.subscriptions.push(
      // Composition changed → re-check which systems this entity matches.
      this.eventBus.on(EntityEvents.COMPONENT_ADDED, refreshMembership),
      // About to lose a component → systems that will stop matching let go
      // while it is still attached, so onEntityRemoved can read it.
      this.eventBus.on(
        EntityEvents.COMPONENT_REMOVING,
        (data: { entity?: Entity; type?: ComponentType }) => {
          const e = data?.entity;
          if (!e || !data.type || this.destroying.has(e.id)) return;
          this.systems.forEach((system) => system.releaseBeforeRemoval(e, data.type!));
        },
      ),
      this.eventBus.on(EntityEvents.COMPONENT_REMOVED, refreshMembership),
      this.eventBus.on(EntityEvents.TAG_ADDED, refreshMembership),
      this.eventBus.on(EntityEvents.TAG_REMOVED, refreshMembership),
      // Activated → add to matching systems; deactivated → remove from all.
      this.eventBus.on(EntityEvents.ACTIVATED, (data: { entity?: Entity }) => {
        if (data?.entity) this.onEntityActivated(data.entity);
      }),
      this.eventBus.on(EntityEvents.DEACTIVATED, (data: { entity?: Entity }) => {
        if (data?.entity) this.onEntityDeactivated(data.entity);
      }),
    );
  }

  /**
   * Called when an entity's components or tags change.
   * Refreshes all systems to check if the entity still matches their queries.
   */
  private onComponentChanged(entity: Entity): void {
    // Mid-destroy, `removeAll()` strips components one at a time, and an entity
    // that still matches a query after the first removal would be handed BACK
    // to that system here — onEntityAdded on a corpse, a body or a mesh minted
    // for it, and then torn down again a component later. The systems already
    // let go of it in destroyEntity; nothing gets it back.
    if (this.destroying.has(entity.id)) return;
    this.systems.forEach(system => {
      system.refreshEntity(entity);
    });
  }

  /**
   * Called when an entity becomes active.
   * Adds the entity to all systems whose queries it matches.
   */
  private onEntityActivated(entity: Entity): void {
    this.systems.forEach(system => {
      system.addEntity(entity);
    });
  }

  /**
   * Called when an entity becomes inactive.
   * Removes the entity from all systems.
   */
  private onEntityDeactivated(entity: Entity): void {
    this.systems.forEach(system => {
      system.removeEntity(entity);
    });
  }

  /**
   * Initialize the world and all its systems.
   * Called automatically on first update() if not called manually.
   * Emits "world.initialized" event.
   */
  initialize(): void {
    if (this._initialized) {
      return;
    }

    this._initialized = true;
    // Over a copy: a system may add others in its onInitialize, and addSystem
    // re-sorts the list in place, so walking the live list skipped whichever
    // systems the sort moved past the cursor (Roboball's robot adds two, and the
    // Physics and SpotLight systems at the end never started). The added ones
    // are initialized by addSystem itself, the world being initialized now.
    for (const system of [...this.systems]) system.initialize();
    // Re-sort: a system may have set its priority during initialize.
    this.sortSystems();
    this.eventBus.emit('world.initialized', { world: this });
  }

  /**
   * Shutdown the world and all its systems.
   * Emits "world.shutdown" event.
   */
  shutdown(): void {
    if (!this._initialized) {
      return;
    }

    this.running = false;
    // Over a copy, for the same reason: a system's onShutdown may remove others.
    for (const system of [...this.systems]) system.shutdown();
    this._initialized = false;
    this.eventBus.emit('world.shutdown', { world: this });
  }

  /**
   * Create a new entity in this world.
   *
   * @param id - Optional custom ID. Auto-generates if not provided.
   * @returns The newly created entity
   * @throws If max entities limit is reached or ID already exists
   */
  createEntity(id?: EntityId): Entity {
    if (this.entities.size >= this.maxEntities) {
      throw new Error(`Maximum entity limit (${this.maxEntities}) reached`);
    }

    const entity = new Entity(this.eventBus, id);

    if (this.entities.has(entity.id)) {
      throw new Error(`Entity with id '${entity.id}' already exists`);
    }

    this.entities.set(entity.id, entity);
    this.eventBus.emit(WorldEvents.ENTITY_CREATED, { world: this, entity });

    // Add to matching systems
    this.systems.forEach(system => {
      system.addEntity(entity);
    });

    return entity;
  }

  /**
   * Get an entity by its ID.
   *
   * @param id - The entity ID to look up
   * @returns The entity, or undefined if not found
   */
  getEntity(id: EntityId): Entity | undefined {
    return this.entities.get(id);
  }

  /**
   * Get all entities in this world.
   * @returns Array of all entities
   */
  getEntities(): Entity[] {
    return Array.from(this.entities.values());
  }

  /**
   * Get all entities that have a specific tag.
   *
   * @param tag - The tag to filter by
   * @returns Array of entities with this tag
   */
  getEntitiesByTag(tag: string): Entity[] {
    return this.getEntities().filter(entity => entity.hasTag(tag));
  }

  /**
   * Get all entities that have a specific component type.
   *
   * @param component - The component class to filter by
   * @returns Array of entities with this component
   */
  getEntitiesWithComponent(component: ComponentType): Entity[] {
    return this.getEntities().filter(entity => entity.has(component));
  }

  /**
   * Get all entities that have ALL specified component types.
   *
   * @param components - Component classes to require
   * @returns Array of entities with all these components
   */
  getEntitiesWithComponents(...components: ComponentType[]): Entity[] {
    return this.getEntities().filter(entity => entity.hasAll(...components));
  }

  /**
   * Query entities using the same query syntax as Systems.
   *
   * This is useful for one-off queries without creating a system.
   * Note: Unlike system queries, this runs fresh each call (not cached).
   *
   * @param query - Query criteria (same as ISystemQuery)
   * @returns Array of matching entities
   */
  query(query: ISystemQuery = {}): Entity[] {
    let entities = this.getEntities();

    // Filter by active entities only
    entities = entities.filter(entity => entity.active);

    // Filter by required components
    if (query.required && query.required.length > 0) {
      entities = entities.filter(entity => entity.hasAll(...(query.required || [])));
    }

    // Filter by excluded components
    if (query.excluded && query.excluded.length > 0) {
      entities = entities.filter(entity => !entity.hasAny(...(query.excluded || [])));
    }

    // Filter by anyOf components
    if (query.anyOf && query.anyOf.length > 0) {
      entities = entities.filter(entity => entity.hasAny(...(query.anyOf || [])));
    }

    // Filter by tags
    if (query.tags && query.tags.length > 0) {
      entities = entities.filter(entity => query.tags!.every(tag => entity.hasTag(tag)));
    }

    // Filter by excluded tags
    if (query.excludedTags && query.excludedTags.length > 0) {
      entities = entities.filter(entity => !query.excludedTags!.some(tag => entity.hasTag(tag)));
    }

    return entities;
  }

  /**
   * Remove an entity from this world.
   *
   * Removes the entity from all systems, calls destroy() on it,
   * and emits "world.entity.removed" event.
   *
   * @param entity - Entity or entity ID to remove
   * @returns True if entity was found and removed
   */
  removeEntity(entity: Entity | EntityId): boolean {
    const entityToRemove = typeof entity === 'string' ? this.entities.get(entity) : entity;

    if (!entityToRemove) {
      return false;
    }

    // Pool-owned entities are returned to the pool (removed from play but kept
    // alive for reuse), not destroyed. This lets existing "on death,
    // removeEntity" code transparently recycle a pooled entity.
    if (this.entityPoolName.has(entityToRemove.id)) {
      return this.release(entityToRemove);
    }

    return this.destroyEntity(entityToRemove);
  }

  /** Truly destroy an entity (the non-pooled removeEntity path). */
  private destroyEntity(entityToRemove: Entity): boolean {
    // Drop any pool bookkeeping (used when a pooled entity is force-destroyed,
    // e.g. removeAllEntities on teardown).
    const poolName = this.entityPoolName.get(entityToRemove.id);
    if (poolName !== undefined) {
      this.entityPoolName.delete(entityToRemove.id);
      const runtime = this.pools.get(poolName);
      if (runtime) {
        const fi = runtime.free.indexOf(entityToRemove);
        if (fi >= 0) runtime.free.splice(fi, 1);
        const ai = runtime.active.indexOf(entityToRemove);
        if (ai >= 0) runtime.active.splice(ai, 1);
      }
    }

    // Remove from all systems first
    this.systems.forEach(system => {
      system.removeEntity(entityToRemove);
    });

    // Destroy the entity (cleans up components)
    this.destroying.add(entityToRemove.id);
    try {
      entityToRemove.destroy();
    } finally {
      this.destroying.delete(entityToRemove.id);
    }
    this.entities.delete(entityToRemove.id);

    this.eventBus.emit(WorldEvents.ENTITY_REMOVED, {
      world: this,
      entity: entityToRemove,
    });

    return true;
  }

  /**
   * Remove all entities from this world. Pooled entities are force-destroyed
   * (their renderer resources are reclaimed by the adapter's teardown, e.g.
   * `renderer.dispose()`), not parked.
   */
  removeAllEntities(): void {
    // Convert to array to avoid mutation during iteration. destroyEntity does
    // the per-entity pool-bookkeeping cleanup (entityPoolName + pool runtime
    // arrays) while the pool maps are still intact, so pooled entities are
    // force-destroyed on this path rather than parked.
    const entitiesToRemove = Array.from(this.entities.values());
    entitiesToRemove.forEach(entity => this.destroyEntity(entity));
    // Drop the (now-empty) pool registries last so the world is fully reset.
    this.pools.clear();
    this.entityPoolName.clear();
  }

  /**
   * Register a reusable entity pool. Pre-allocates `size` entities (each built
   * once by `options.build`) and parks them (`active = false`, so they leave
   * every system's query set while staying alive). Spawn with {@link acquire};
   * despawn by calling {@link removeEntity} on a pooled entity (it's released
   * back to the pool, not destroyed) or {@link release} directly.
   *
   * Idempotent per name — a second call with the same name is ignored.
   */
  registerPool(name: string, options: EntityPoolOptions): void {
    if (this.pools.has(name)) return;
    const runtime: EntityPoolRuntime = { reset: options.reset, free: [], active: [] };
    this.pools.set(name, runtime);
    for (let i = 0; i < options.size; i++) {
      // Name pooled entities after their pool (`enemy-0`, `enemy-1`, …) so they
      // read clearly in entity inspectors / debuggers instead of `entity-N`.
      const entity = this.createEntity(`${name}-${i}`);
      this.entityPoolName.set(entity.id, name);
      options.build(entity);
      entity.active = false; // park: leaves all systems, resources kept
      runtime.free.push(entity);
    }
  }

  /**
   * Acquire a parked entity from the named pool and bring it into play: runs
   * the pool's `reset(entity, data)`, then re-activates it (re-adding it to
   * matching systems). When the pool is exhausted, the oldest live entity is
   * recycled. Returns null only if no pool is registered under `name`.
   */
  acquire(name: string, data?: unknown): Entity | null {
    const runtime = this.pools.get(name);
    if (!runtime) return null;
    let entity = runtime.free.pop();
    if (!entity) {
      // Exhausted — recycle the oldest live one.
      entity = runtime.active.shift();
      if (!entity) return null; // size 0
      entity.active = false; // park before reset so re-activate is a clean cycle
    }
    runtime.reset?.(entity, data);
    entity.active = true; // unpark: re-added to matching systems
    runtime.active.push(entity);
    return entity;
  }

  /**
   * Return a pool-owned entity to its pool — removed from play (`active =
   * false`) but kept alive for reuse. No-op (returns false) for entities that
   * aren't pool-owned.
   */
  release(entity: Entity): boolean {
    const name = this.entityPoolName.get(entity.id);
    if (name === undefined) return false;
    const runtime = this.pools.get(name);
    if (!runtime) return false;
    const i = runtime.active.indexOf(entity);
    if (i >= 0) runtime.active.splice(i, 1);
    if (!runtime.free.includes(entity)) {
      entity.active = false;
      runtime.free.push(entity);
    }
    return true;
  }

  /**
   * Add a system to this world.
   *
   * The system will be:
   * - Given a reference to this world
   * - Sorted by priority (higher = runs first)
   * - Initialized if the world is already initialized
   * - Given all existing entities that match its query
   *
   * @param system - The system to add
   */
  addSystem(system: System | SystemConstructor): void {
    // Accept the class itself — `world.addSystem(MovementSystem)`. Construct it
    // here; setWorld() then injects the event bus, so callers never have to
    // hand-wire `world.getEventBus()`. An already-built instance still works
    // (e.g. when a system needs constructor config).
    const instance = typeof system === 'function' ? new system() : system;

    if (this.systems.includes(instance)) {
      return;
    }

    // Set the world reference on the system (also injects the event bus).
    (instance as any).setWorld(this);

    this.systems.push(instance);

    // Initialize immediately if world is already initialized
    if (this._initialized) {
      instance.initialize();
    }

    // Sort AFTER initialize, not before. A system is entitled to set its
    // priority in `onInitialize` — several do — and sorting first pinned them
    // at the default while their real priority was assigned a moment later and
    // never re-read. PoolSystem asked for 900 that way and ran mid-pack, so
    // other systems reached its blueprint entities before it captured them and
    // three pools in the spaceshooter silently never existed.
    this.sortSystems();

    // Add existing entities to the new system
    this.entities.forEach(entity => {
      instance.addEntity(entity);
    });

    this.eventBus.emit('world.system.added', { world: this, system: instance });
  }

  /**
   * Order systems by priority, highest first. Called after any change that can
   * affect priority — adding a system, or initializing the world.
   */
  private sortSystems(): void {
    this.systems.sort((a, b) => b.priority - a.priority);
  }

  /**
   * Remove a system from this world.
   *
   * Shuts down the system and clears its world reference.
   *
   * @param system - The system to remove
   * @returns True if system was found and removed
   */
  removeSystem(system: System): boolean {
    const index = this.systems.indexOf(system);
    if (index === -1) {
      return false;
    }

    system.shutdown();
    this.systems.splice(index, 1);

    // Clear the world reference
    (system as any).setWorld(undefined);

    this.eventBus.emit('world.system.removed', { world: this, system });
    return true;
  }

  /**
   * Get a system by its class.
   *
   * @param SystemClass - The system class to find
   * @returns The system instance, or undefined if not found
   */
  getSystem<T extends System>(SystemClass: new (...args: any[]) => T): T | undefined {
    return this.systems.find(system => system instanceof SystemClass) as T | undefined;
  }

  /**
   * Get all systems in this world.
   * @returns Array of all systems (copy, sorted by priority)
   */
  getSystems(): System[] {
    return [...this.systems];
  }

  /**
   * Update all systems for one frame.
   *
   * This is your main game loop call. It:
   * - Auto-initializes if needed
   * - Emits "world.update.start" event
   * - Updates each enabled system (respecting pause state)
   * - Emits "world.update.end" event
   *
   * @param realDeltaTime - Real time since last frame in seconds; systems get it times `timeScale`
   */
  /**
   * Rolling per-system update cost in ms, or null when profiling is off.
   *
   * Off by default and switched on by whoever asks (the perf panel). The map is
   * the flag: allocating it turns the timing on, and dropping it turns it off,
   * so the hot path costs one null check when nobody is looking.
   */
  systemTimings: Map<string, number> | null = null;

  /** Start or stop per-system timing. Starting clears whatever was measured. */
  profileSystems(on: boolean): void {
    this.systemTimings = on ? new Map() : null;
  }

  update(realDeltaTime: number): void {
    // Game time: the frame's real time, sped up or slowed down by timeScale.
    const deltaTime = realDeltaTime * this._timeScale;
    // Auto-initialize on first update
    if (!this._initialized) {
      this.initialize();
    }

    this.running = true;

    // Start a new frame for duplicate event detection
    this.eventBus.startFrame();
    this.raceDetector?.beginFrame();

    this.eventBus.emit('world.update.start', { world: this, deltaTime });

    this.systems.forEach(system => {
      if (system.enabled) {
        // Skip pauseable systems when world is paused
        if (this._paused && system.pauseable) {
          return;
        }
        // Captured BEFORE the update, and read from the local afterwards. A
        // system's update runs arbitrary code, and that code can switch
        // profiling off mid-loop — a scene reload tears down the panel that
        // asked for it, whose shutdown nulls the map. TypeScript does not
        // invalidate narrowing on `this.systemTimings` across the call, so the
        // obvious version compiles clean and throws "Cannot read properties of
        // null" inside the render loop.
        const timings = this.systemTimings;
        if (timings) {
          // Two clock reads per system per frame, and only while something is
          // asking. A frame that misses its budget on the CPU cannot be
          // diagnosed by disabling systems one at a time and guessing from feel
          // — the cost is usually one system and it is rarely the suspected one.
          const started = performance.now();
          system.update(deltaTime);
          const name = system.constructor.name;
          const previous = timings.get(name) ?? 0;
          // Exponential average: steady enough to read while frame times jitter,
          // quick enough to answer within a second of a system being switched
          // off. Writing into the captured map is harmless if profiling stopped
          // during the update — it is the map nobody is reading any more.
          timings.set(name, previous * 0.9 + (performance.now() - started) * 0.1);
        } else {
          system.update(deltaTime);
        }
      }
    });

    this.eventBus.emit('world.update.end', { world: this, deltaTime });
  }

  /**
   * Check if the world is currently running.
   * @returns True if update() has been called at least once
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Get the current number of entities.
   */
  getEntityCount(): number {
    return this.entities.size;
  }

  /**
   * Get the maximum allowed entities.
   */
  getMaxEntities(): number {
    return this.maxEntities;
  }

  /**
   * Completely destroy this world.
   *
   * Shuts down all systems, removes all entities, clears all
   * event subscriptions, and resets the EventBus.
   */
  destroy(): void {
    this.shutdown();
    this.removeAllEntities();
    this.systems = [];
    this.subscriptions.forEach(unsubscribe => unsubscribe());
    this.subscriptions = [];
    this.eventBus.clear();
  }

  /**
   * Convert the world state to JSON for debugging/serialization.
   */
  toJSON(): any {
    return {
      entityCount: this.entities.size,
      maxEntities: this.maxEntities,
      systems: this.systems.map(s => s.constructor.name),
      entities: Array.from(this.entities.values()).map(e => e.toJSON()),
      running: this.running,
      initialized: this._initialized,
    };
  }
}
