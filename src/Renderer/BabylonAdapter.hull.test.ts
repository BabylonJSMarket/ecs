/**
 * A 'mesh' body that flies gets the convex hull of its mesh; one that holds
 * still gets the mesh itself. (A dynamic one used to get its bounding box, so a
 * robot's blown-off cap tumbled as a crate.) Havok and its aggregates are faked:
 * the test reads only the shape each body asked for.
 */
import { describe, it, expect, vi } from 'vitest';
import { MeshBuilder, NullEngine, PhysicsShapeType, Scene } from '@babylonjs/core';

vi.mock('@babylonjs/havok', () => ({ default: () => Promise.resolve({}) }));

const made = vi.hoisted(() => [] as Array<{ mesh: unknown; shape: number }>);

vi.mock('@babylonjs/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@babylonjs/core')>();
  class FakeHavokPlugin {
    name = 'HavokPlugin';
    gravity = new core.Vector3();
    getPluginVersion() { return 2; }
    setGravity(g: InstanceType<typeof core.Vector3>) { this.gravity = g.clone(); }
    setTimeStep() {}
    getTimeStep() { return 1 / 60; }
    executeStep() {}
    setVelocityLimits() {}
    dispose() {}
  }
  class FakeAggregate {
    body = { setMotionType() {}, setPrestepType() {}, setMassProperties() {}, setAngularDamping() {}, setCollisionCallbackEnabled() {}, disablePreStep: true };
    constructor(mesh: unknown, shape: number) {
      made.push({ mesh, shape });
    }
    dispose() {}
  }
  return { ...core, HavokPlugin: FakeHavokPlugin, PhysicsAggregate: FakeAggregate };
});

const { BabylonAdapter } = await import('./BabylonAdapter');

describe('BabylonAdapter: mesh-shaped bodies', () => {
  it('a dynamic mesh body is its convex hull; a static or kinematic one is its triangles', async () => {
    const adapter = new BabylonAdapter();
    adapter.engine = new NullEngine();
    adapter.scene = new Scene(adapter.engine);
    await (adapter as unknown as { ensureHavok(): Promise<void> }).ensureHavok();
    const meshes = (adapter as unknown as { meshesByMeshId: Map<string, unknown> }).meshesByMeshId;
    for (const id of ['cap', 'rock', 'door']) meshes.set(id, MeshBuilder.CreateSphere(id, {}, adapter.scene));
    const opts = { mass: 1, friction: 0.5, restitution: 0.2, shapeType: 'mesh' as const, lockRotation: false };
    expect(adapter.physicsCreateBody('cap', { ...opts, motionType: 'dynamic' })).toBe(true);
    expect(adapter.physicsCreateBody('rock', { ...opts, motionType: 'static' })).toBe(true);
    expect(adapter.physicsCreateBody('door', { ...opts, motionType: 'kinematic' })).toBe(true);
    expect(made.map((m) => m.shape)).toEqual([PhysicsShapeType.CONVEX_HULL, PhysicsShapeType.MESH, PhysicsShapeType.MESH]);
  });
});
